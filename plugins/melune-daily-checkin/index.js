// melune-daily-checkin v1.2.0 (melune-ext/v1)
// One-tap daily VIP claim, full 4-step concept tasks, full-month cloud calendar sync
// (passes month=YYYY-MM + merges data.list & data.sign_list), and live status badge.

module.exports = defineMelunePlugin({
  async setup(ctx) {
    const HISTORY_KEY = 'history.v1';
    const CONFIG_KEY = 'config.v1';

    const VIP_ERROR_HINTS = {
      131001: '今日已领取，明天再来',
      20018: '登录已过期，请重新登录',
      297001: '今日特权已升级',
      297002: '当前已享高阶特权，无需重复升级',
    };

    const ALREADY_CODES = new Set([131001, 297001, 297002]);
    const ALREADY_RE = /已领取|已升级|无需升级|已完成|已是|已经|重复|上限|次数已用完/i;

    const pad = (n) => String(n).padStart(2, '0');
    const formatDate = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const formatMonth = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;

    function formatSecondsDate(sec) {
      const d = new Date(sec * 1000);
      if (Number.isNaN(d.getTime())) return '';
      return formatDate(d);
    }

    function extractBody(resOrErr) {
      if (!resOrErr || typeof resOrErr !== 'object') return null;
      if (resOrErr.response && resOrErr.response.body && typeof resOrErr.response.body === 'object') {
        return resOrErr.response.body;
      }
      if (resOrErr.response && resOrErr.response.data && typeof resOrErr.response.data === 'object') {
        return resOrErr.response.data;
      }
      if (resOrErr.body && typeof resOrErr.body === 'object') return resOrErr.body;
      return resOrErr;
    }

    function isAlreadySatisfied(resOrErr) {
      const body = extractBody(resOrErr);
      const code = Number(body && (body.error_code ?? body.errcode ?? body.code));
      if (Number.isFinite(code) && ALREADY_CODES.has(code)) return true;
      const msg = String(
        (body && (body.error_msg ?? body.msg ?? body.errmsg)) ||
          (resOrErr && typeof resOrErr.message === 'string' ? resOrErr.message : ''),
      ).trim();
      return Boolean(msg && ALREADY_RE.test(msg));
    }

    function getErrorMsg(err, fallback) {
      const body = extractBody(err);
      const msg = body && (body.error_msg ?? body.msg ?? body.errmsg ?? (body.data && body.data.msg));
      if (typeof msg === 'string' && msg.trim()) return msg.trim();
      const code = Number(body && (body.error_code ?? body.errcode ?? body.code));
      if (Number.isFinite(code) && code !== 0 && code !== 200) {
        return VIP_ERROR_HINTS[code] || `${fallback}（错误码 ${code}）`;
      }
      if (err && typeof err.message === 'string' && err.message.trim()) return err.message.trim();
      return `${fallback}，请稍后重试`;
    }

    function evalResp(resOrErr, fallback, successText = '已完成') {
      if (!resOrErr || typeof resOrErr !== 'object') {
        return { ok: false, already: false, status: 'failed', detail: `${fallback}（无响应）` };
      }
      const body = extractBody(resOrErr) || {};
      const codeRaw = body.error_code ?? body.errcode ?? body.code;
      const codeNum = codeRaw !== undefined && codeRaw !== null && codeRaw !== '' ? Number(codeRaw) : null;
      const statusVal = body.status;
      const msg = String(body.error_msg ?? body.msg ?? body.errmsg ?? '').trim();

      if (isAlreadySatisfied(resOrErr)) {
        return {
          ok: true,
          already: true,
          status: 'already',
          detail: msg || (codeNum !== null ? VIP_ERROR_HINTS[codeNum] : '') || '今日已完成',
        };
      }
      if (statusVal === 0 || (codeNum !== null && Number.isFinite(codeNum) && codeNum !== 0 && codeNum !== 200)) {
        const hint = codeNum !== null ? VIP_ERROR_HINTS[codeNum] : '';
        return {
          ok: false,
          already: false,
          status: 'failed',
          detail: msg || hint || (codeNum !== null ? `${fallback}（错误码 ${codeNum}）` : fallback),
        };
      }
      if (statusVal === 1 || codeNum === 0 || Number(resOrErr.status) === 200) {
        return { ok: true, already: false, status: 'success', detail: msg || successText };
      }
      return { ok: false, already: false, status: 'failed', detail: msg || fallback };
    }

    function evalCaught(err, fallback, alreadyFallback = '今日已完成') {
      if (isAlreadySatisfied(err)) {
        return { ok: true, already: true, status: 'already', detail: getErrorMsg(err, alreadyFallback) };
      }
      return { ok: false, already: false, status: 'failed', detail: getErrorMsg(err, fallback) };
    }

    let config = await ctx.storage.get(CONFIG_KEY, {
      autoRunOnLaunch: false,
      enableConceptTasks: false,
    });
    let history = await ctx.storage.get(HISTORY_KEY, {});
    let running = false;
    let syncingCloud = false;
    let lastSteps = [];
    let lastNotice = '';
    let lastNoticeTone = 'info';
    let lastSyncedMap = {};
    let expiryCache = {};
    let cloudCountMap = {};

    const logInfo = (msg) => typeof ctx.log === 'function' && ctx.log('info', msg);
    const logWarn = (msg) => typeof ctx.log === 'function' && ctx.log('warn', msg);

    function ensureUserRecord(uid) {
      const key = String(uid);
      if (!history[key] || typeof history[key] !== 'object') {
        history[key] = { claimed: [], failed: [] };
      }
      if (!Array.isArray(history[key].claimed)) history[key].claimed = [];
      if (!Array.isArray(history[key].failed)) history[key].failed = [];
      const claimedSet = new Set(history[key].claimed);
      history[key].failed = history[key].failed.filter((d) => !claimedSet.has(d));
      return history[key];
    }

    function calcStreak(claimedArr) {
      const set = new Set(Array.isArray(claimedArr) ? claimedArr : []);
      let streak = 0;
      const cur = new Date();
      if (!set.has(formatDate(cur))) cur.setDate(cur.getDate() - 1);
      while (set.has(formatDate(cur))) {
        streak += 1;
        cur.setDate(cur.getDate() - 1);
      }
      return streak;
    }

    function buildCalendar(claimedArr, failedArr) {
      const claimedSet = new Set(Array.isArray(claimedArr) ? claimedArr : []);
      const failedSet = new Set(Array.isArray(failedArr) ? failedArr : []);
      const now = new Date();
      const year = now.getFullYear();
      const month = now.getMonth();
      const todayDay = now.getDate();
      const todayStr = formatDate(now);
      const firstDay = new Date(year, month, 1);
      const daysInMonth = new Date(year, month + 1, 0).getDate();
      const startOffset = (firstDay.getDay() + 6) % 7;

      const cells = [];
      for (let i = 0; i < startOffset; i += 1) {
        cells.push({ empty: true, key: `pad-${i}` });
      }
      let claimedInMonth = 0;
      for (let day = 1; day <= daysInMonth; day += 1) {
        const key = `${year}-${pad(month + 1)}-${pad(day)}`;
        const isClaimed = claimedSet.has(key);
        if (isClaimed) claimedInMonth += 1;
        cells.push({
          empty: false,
          key,
          day,
          isToday: key === todayStr,
          isClaimed,
          isFailed: !isClaimed && failedSet.has(key),
          isFuture: day > todayDay,
        });
      }
      return {
        title: `${year}年${pad(month + 1)}月 · 本月已打卡 ${claimedInMonth}/${daysInMonth} 天`,
        claimedInMonth,
        cells,
      };
    }

    function extractDatesFromRecordPayload(res) {
      const body = extractBody(res) || {};
      const data = body.data || body;
      if (!data || typeof data !== 'object') return [];
      const fallbackMonth = typeof data.month === 'string' && /^\d{4}-\d{2}$/.test(data.month)
        ? data.month
        : formatMonth();
      const arrays = [
        data.list,
        data.sign_list,
        data.records,
        data.record_list,
        data.day_list,
        data.receive_days,
        Array.isArray(data) ? data : null,
      ].filter(Array.isArray);

      const dates = new Set();
      for (const arr of arrays) {
        for (const item of arr) {
          if (typeof item === 'string') {
            if (/^\d{4}-\d{2}-\d{2}/.test(item)) dates.add(item.slice(0, 10));
            else if (/^\d{8}$/.test(item)) dates.add(`${item.slice(0, 4)}-${item.slice(4, 6)}-${item.slice(6, 8)}`);
            continue;
          }
          if (typeof item === 'number') {
            if (item >= 1 && item <= 31) {
              dates.add(`${fallbackMonth}-${pad(item)}`);
            } else if (item > 1e9) {
              const fmt = formatSecondsDate(item > 1e12 ? item / 1000 : item);
              if (fmt) dates.add(fmt);
            }
            continue;
          }
          if (!item || typeof item !== 'object') continue;
          // Respect explicit unreceived flags only when explicitly 0 and no vip_type
          if (item.receive_vip === 0 && !item.vip_type && item.status === 0) continue;
          const raw =
            item.day ??
            item.receive_day ??
            item.date ??
            item.sign_day ??
            item.receive_time ??
            item.time ??
            item.addtime;
          if (typeof raw === 'string') {
            if (/^\d{4}-\d{2}-\d{2}/.test(raw)) dates.add(raw.slice(0, 10));
            else if (/^\d{8}$/.test(raw)) dates.add(`${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`);
            else if (/^\d{1,2}$/.test(raw)) dates.add(`${fallbackMonth}-${pad(Number(raw))}`);
          } else if (typeof raw === 'number') {
            if (raw >= 1 && raw <= 31) {
              dates.add(`${fallbackMonth}-${pad(raw)}`);
            } else if (raw > 1e9) {
              const fmt = formatSecondsDate(raw > 1e12 ? raw / 1000 : raw);
              if (fmt) dates.add(fmt);
            }
          }
        }
      }
      return Array.from(dates);
    }

    async function fetchCloudMonthDates(userid) {
      const month = formatMonth();
      const found = new Set();
      try {
        // Pass explicit current month + latest_limit so KuGou never defaults to an older month!
        const res = await ctx.kugou.callRoute(
          '/youth/month/vip/record',
          { month, latest_limit: 100 },
          { userid },
        );
        for (const d of extractDatesFromRecordPayload(res)) found.add(d);
      } catch {
        // fallback below
      }
      // Also query unfiltered latest records if current month returned fewer than 2 entries
      if (found.size < 2) {
        try {
          const res2 = await ctx.kugou.callRoute('/youth/month/vip/record', { latest_limit: 100 }, { userid });
          for (const d of extractDatesFromRecordPayload(res2)) found.add(d);
        } catch {
          // non-fatal
        }
      }
      return Array.from(found).sort();
    }

    async function fetchVipExpiry(userid) {
      try {
        const unionRes = await ctx.kugou.callRoute('/user/batch/union/vipinfo', { userids: userid }, { userid });
        const busiVip = unionRes && unionRes.body && unionRes.body.data && unionRes.body.data.busi_vip;
        if (busiVip && typeof busiVip === 'object') {
          const arr = busiVip[userid] || busiVip[Number(userid)];
          if (Array.isArray(arr)) {
            const tvip = arr.find(
              (v) => v && (v.product_type === 'tvip' || v.busi_type === 'concept') && Number(v.is_vip) === 1,
            );
            if (tvip && tvip.vip_end_time) return String(tvip.vip_end_time);
          }
        }
      } catch {
        // fallback below
      }
      try {
        const vipRes = await ctx.kugou.callRoute('/user/vip/detail', {}, { userid });
        const list = vipRes && vipRes.body && vipRes.body.data && vipRes.body.data.busi_vip;
        if (Array.isArray(list)) {
          const tvip = list.find((v) => v && v.product_type === 'tvip' && v.vip_end_time);
          if (tvip && tvip.vip_end_time) return String(tvip.vip_end_time);
          const anyVip = list.find((v) => v && Number(v.is_vip) === 1 && v.vip_end_time);
          if (anyVip && anyVip.vip_end_time) return String(anyVip.vip_end_time);
        }
      } catch {
        // non-fatal
      }
      return '';
    }

    async function syncCloudState(userid, silent = true) {
      if (!userid || syncingCloud) return;
      syncingCloud = true;
      lastSyncedMap[userid] = Date.now();
      try {
        const [cloudDates, expiry] = await Promise.all([
          fetchCloudMonthDates(userid),
          fetchVipExpiry(userid),
        ]);
        const curMonthPrefix = formatMonth();
        const inMonthCloud = cloudDates.filter((d) => d.startsWith(curMonthPrefix));
        cloudCountMap[userid] = inMonthCloud.length;

        const rec = ensureUserRecord(userid);
        let changed = false;
        for (const d of cloudDates) {
          if (!rec.claimed.includes(d)) {
            rec.claimed.push(d);
            changed = true;
          }
        }
        if (rec.failed.length) {
          const claimedSet = new Set(rec.claimed);
          const nextFailed = rec.failed.filter((d) => !claimedSet.has(d));
          if (nextFailed.length !== rec.failed.length) {
            rec.failed = nextFailed;
            changed = true;
          }
        }
        if (expiry) expiryCache[userid] = expiry;
        if (changed) {
          rec.claimed.sort();
          await ctx.storage.set(HISTORY_KEY, history);
        }
        logInfo(`已同步云端记录：本月 ${inMonthCloud.length} 天 / 累计拉取 ${cloudDates.length} 天`);
        if (!silent) {
          ctx.ui.toast(`已同步云端打卡记录（本月 ${inMonthCloud.length} 天）`);
        }
      } finally {
        syncingCloud = false;
        ctx.ui.refreshPanel();
      }
    }

    async function runConceptListenChain(userid) {
      const safeId = 666075191;
      let lastDetail = '听歌上报接口暂不可用';
      let succeededChannel = '';
      let already = false;

      try {
        await ctx.kugou
          .callRoute('/user/listen/report', { event: 'start', mixsongid: safeId, duration: 0 }, { userid })
          .catch(() => null);
        const endRes = await ctx.kugou.callRoute(
          '/user/listen/report',
          { event: 'end', mixsongid: safeId, duration: 180000 },
          { userid },
        );
        const ev = evalResp(endRes, '听歌事件上报未成功', '已通过听歌事件上报完成');
        if (ev.already) {
          already = true;
          succeededChannel = ev.detail || '今日听歌打卡已完成';
        } else if (ev.ok) {
          succeededChannel = ev.detail;
        } else {
          lastDetail = ev.detail;
        }
      } catch (e) {
        const ev = evalCaught(e, '听歌事件上报失败', '今日听歌打卡已完成');
        if (ev.ok) {
          already = ev.already;
          succeededChannel = ev.detail;
        } else {
          lastDetail = ev.detail;
        }
      }

      if (!succeededChannel) {
        try {
          const histRes = await ctx.kugou.callRoute('/playhistory/upload', { mxid: safeId }, { userid });
          const ev = evalResp(histRes, '播放历史上报未成功', '已通过播放历史上报完成');
          if (ev.ok) {
            already = ev.already;
            succeededChannel = ev.detail;
          } else {
            lastDetail = ev.detail;
          }
        } catch (e) {
          const ev = evalCaught(e, '播放历史上报失败', '今日听歌打卡已完成');
          if (ev.ok) {
            already = ev.already;
            succeededChannel = ev.detail;
          } else {
            lastDetail = ev.detail;
          }
        }
      }

      if (!succeededChannel) {
        try {
          const gradeRes = await ctx.kugou.callRoute('/user/grade/info', { d_sec: 0, diff_sec: 180 }, { userid });
          const ev = evalResp(gradeRes, '听歌时长上报未成功', '已通过听歌时长上报完成');
          if (ev.ok) {
            already = ev.already;
            succeededChannel = ev.detail;
          } else {
            lastDetail = ev.detail;
          }
        } catch (e) {
          const ev = evalCaught(e, '听歌时长上报失败', '今日听歌打卡已完成');
          if (ev.ok) {
            already = ev.already;
            succeededChannel = ev.detail;
          } else {
            lastDetail = ev.detail;
          }
        }
      }

      try {
        const legacyRes = await ctx.kugou.callRoute('/youth/listen/song', { mixsongid: safeId }, { userid });
        if (!succeededChannel) {
          const ev = evalResp(legacyRes, '听歌打卡未成功', '听歌打卡已完成');
          if (ev.ok) {
            already = ev.already;
            succeededChannel = ev.detail;
          }
        }
      } catch {
        // non-blocking
      }

      if (succeededChannel) {
        return { ok: true, already, status: already ? 'already' : 'success', detail: succeededChannel };
      }
      return { ok: false, already: false, status: 'failed', detail: lastDetail };
    }

    async function runForUser(userid, silent = false) {
      const today = formatDate();
      const steps = [
        { label: '基础畅听 VIP', status: 'running', detail: '领取中…' },
        { label: '特权升级同步', status: 'idle', detail: '' },
      ];
      if (config.enableConceptTasks) {
        steps.push({ label: '概念版广告打卡', status: 'idle', detail: '' });
        steps.push({ label: '概念版听歌打卡', status: 'idle', detail: '' });
      }
      lastSteps = steps;
      ctx.ui.refreshPanel();

      let s1;
      try {
        const r1 = await ctx.kugou.callRoute('/youth/day/vip', { receive_day: today }, { userid });
        s1 = evalResp(r1, '基础畅听领取失败', '已领取 1 天畅听 VIP');
      } catch (e) {
        s1 = evalCaught(e, '基础畅听领取失败', '今日已领取，明天再来');
      }
      steps[0] = { label: '基础畅听 VIP', status: s1.status, detail: s1.detail };

      steps[1] = { label: '特权升级同步', status: 'running', detail: '升级中…' };
      ctx.ui.refreshPanel();
      let s2;
      try {
        const r2 = await ctx.kugou.callRoute('/youth/day/vip/upgrade', {}, { userid });
        s2 = evalResp(r2, '特权升级未成功', '特权已升级');
      } catch (e) {
        s2 = evalCaught(e, '特权升级失败', '今日特权已升级');
      }
      steps[1] = { label: '特权升级同步', status: s2.status, detail: s2.detail };

      let s3 = { ok: false, already: false, status: 'skipped', detail: '已关闭' };
      let s4 = { ok: false, already: false, status: 'skipped', detail: '已关闭' };
      if (config.enableConceptTasks) {
        steps[2] = { label: '概念版广告打卡', status: 'running', detail: '执行中…' };
        ctx.ui.refreshPanel();
        try {
          const r3 = await ctx.kugou.callRoute('/youth/vip', {}, { userid });
          s3 = evalResp(r3, '广告打卡未成功', '广告打卡已完成');
        } catch (e) {
          s3 = evalCaught(e, '广告打卡失败', '今日广告打卡已完成');
        }
        steps[2] = { label: '概念版广告打卡', status: s3.status, detail: s3.detail };

        steps[3] = { label: '概念版听歌打卡', status: 'running', detail: '上报中…' };
        ctx.ui.refreshPanel();
        s4 = await runConceptListenChain(userid);
        steps[3] = { label: '概念版听歌打卡', status: s4.status, detail: s4.detail };
      }

      const ok = s1.ok || s2.ok || (config.enableConceptTasks && (s3.ok || s4.ok));
      const rec = ensureUserRecord(userid);
      if (ok) {
        if (!rec.claimed.includes(today)) rec.claimed.push(today);
        rec.failed = rec.failed.filter((d) => d !== today);
      } else if (!rec.claimed.includes(today) && !rec.failed.includes(today)) {
        rec.failed.push(today);
      }
      await ctx.storage.set(HISTORY_KEY, history);

      await Promise.all([
        ctx.kugou.refreshAccount(userid).catch(() => {}),
        syncCloudState(userid, true).catch(() => {}),
      ]);

      if (ok) {
        lastNoticeTone = 'success';
        lastNotice = s1.already && s2.already
          ? '今日畅听与特权均已完成，无需重复领取'
          : `今日签到同步完成（${s1.detail || s2.detail || '成功'}）`;
        logInfo(lastNotice);
      } else {
        lastNoticeTone = 'error';
        lastNotice = `签到未完成：${s1.detail || s2.detail}`;
        logWarn(lastNotice);
      }
      if (!silent) ctx.ui.toast(lastNotice);
      ctx.ui.refreshPanel();
      return ok;
    }

    async function handleClaimActive(silent = false) {
      const acc = ctx.kugou.getActiveAccount();
      if (!acc) {
        if (!silent) ctx.ui.toast('请先在档案页登录酷狗账号');
        return;
      }
      if (running) return;
      running = true;
      ctx.ui.refreshPanel();
      try {
        await runForUser(acc.userid, silent);
      } finally {
        running = false;
        ctx.ui.refreshPanel();
      }
    }

    async function handleClaimAll() {
      const list = ctx.kugou.listAccounts();
      if (!list.length) {
        ctx.ui.toast('请先登录至少一个账号');
        return;
      }
      if (running) return;
      running = true;
      ctx.ui.refreshPanel();
      let okCount = 0;
      try {
        for (const acc of list) {
          const ok = await runForUser(acc.userid, true);
          if (ok) okCount += 1;
        }
        ctx.ui.toast(`多账号轮签完成：成功 ${okCount}/${list.length}`);
      } finally {
        running = false;
        ctx.ui.refreshPanel();
      }
    }

    ctx.onAppLaunch(async () => {
      if (!config.autoRunOnLaunch) return;
      const acc = ctx.kugou.getActiveAccount();
      if (!acc) return;
      const rec = ensureUserRecord(acc.userid);
      if (rec.claimed.includes(formatDate())) return;
      await handleClaimActive(true);
    });

    ctx.registerPanel({
      getBadge() {
        const acc = ctx.kugou.getActiveAccount();
        if (!acc) return { text: '未登录', tone: 'muted' };
        const rec = ensureUserRecord(acc.userid);
        const claimedToday = rec.claimed.includes(formatDate());
        const streak = calcStreak(rec.claimed);
        if (claimedToday) {
          return { text: streak > 1 ? `已签 · ${streak}天` : '今日已签 ✓', tone: 'success' };
        }
        return { text: '今日待签', tone: 'accent' };
      },

      render() {
        const acc = ctx.kugou.getActiveAccount();
        const accounts = ctx.kugou.listAccounts();
        if (!acc) {
          return {
            sections: [
              {
                blocks: [
                  {
                    type: 'notice',
                    tone: 'info',
                    title: '请先登录酷狗账号',
                    text: '在「我的」登录账号后，即可一键领取每日畅听 VIP 并同步月度打卡记录。',
                  },
                ],
              },
            ],
          };
        }

        const lastSyncAt = lastSyncedMap[acc.userid] || 0;
        if (!syncingCloud && Date.now() - lastSyncAt > 45_000) {
          void syncCloudState(acc.userid, true);
        }

        const rec = ensureUserRecord(acc.userid);
        const today = formatDate();
        const claimedToday = rec.claimed.includes(today);
        const streak = calcStreak(rec.claimed);
        const cal = buildCalendar(rec.claimed, rec.failed);

        const endTimeStr = expiryCache[acc.userid] || acc.tvipEndTime || acc.vipEndTime || '';
        let remainDays = '--';
        if (endTimeStr) {
          const ts = Date.parse(String(endTimeStr).replace(/-/g, '/'));
          if (!Number.isNaN(ts)) {
            remainDays = String(Math.max(0, Math.ceil((ts - Date.now()) / (24 * 3600 * 1000))));
          }
        }

        const actionButtons = [
          {
            id: 'claim-active',
            label: running ? '签到中…' : claimedToday ? '今日已签 · 核验' : '一键今日签到',
            action: 'claim_active',
            variant: 'primary',
            loading: running,
          },
        ];
        if (accounts.length > 1) {
          actionButtons.push({
            id: 'claim-all',
            label: `全号轮签 (${accounts.length})`,
            action: 'claim_all',
            variant: 'secondary',
            disabled: running,
          });
        } else {
          actionButtons.push({
            id: 'sync-cloud',
            label: syncingCloud ? '同步中…' : '刷新云端日历',
            action: 'sync_cloud',
            variant: 'secondary',
            loading: syncingCloud,
            disabled: running,
          });
        }

        const primaryBlocks = [
          {
            type: 'hero-stat',
            label: `${acc.nickname} · 畅听剩余`,
            value: remainDays,
            unit: '天',
            sub: endTimeStr ? `有效期至 ${endTimeStr}` : '点击下方按钮同步最新权益状态',
            badge: `连签 ${streak} 天`,
          },
          { type: 'button-row', buttons: actionButtons },
        ];

        if (lastNotice) {
          primaryBlocks.push({ type: 'notice', tone: lastNoticeTone, text: lastNotice });
        }
        if (lastSteps.length) {
          primaryBlocks.push({ type: 'steps', items: lastSteps });
        }

        return {
          sections: [
            { title: '今日打卡', blocks: primaryBlocks },
            { title: '本月打卡日历', blocks: [{ type: 'calendar', title: cal.title, cells: cal.cells }] },
            {
              title: '自动化设置',
              blocks: [
                {
                  type: 'toggle',
                  id: 'autoRunOnLaunch',
                  label: '打开软件自动静默签到',
                  sub: '开启后每天首次打开弥音时自动领取今日畅听',
                  value: Boolean(config.autoRunOnLaunch),
                  action: 'toggle_config',
                },
                {
                  type: 'toggle',
                  id: 'enableConceptTasks',
                  label: '附加概念版任务链路',
                  sub: '额外执行广告与听歌打卡上报',
                  value: Boolean(config.enableConceptTasks),
                  action: 'toggle_config',
                },
              ],
            },
          ],
        };
      },

      async onAction(action, payload) {
        if (action === 'claim_active') {
          await handleClaimActive(false);
          return;
        }
        if (action === 'claim_all') {
          await handleClaimAll();
          return;
        }
        if (action === 'sync_cloud') {
          const acc = ctx.kugou.getActiveAccount();
          if (acc) await syncCloudState(acc.userid, false);
          return;
        }
        if (action === 'toggle_config' && payload && typeof payload.id === 'string') {
          config = { ...config, [payload.id]: Boolean(payload.value) };
          await ctx.storage.set(CONFIG_KEY, config);
          ctx.ui.refreshPanel();
        }
      },
    });
  },
});
