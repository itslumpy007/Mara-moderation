import {
  eulerPollingConfigured, getTikTokLiveSettings, queueTikTokLiveAlert
} from './tiktok-live.js';

export const tiktokPollInterval = 6 * 60 * 1000;
const alertRefreshInterval = 30 * 60 * 1000;
const eulerBase = 'https://api.eulerstream.com';
const normalizeHandle = value => String(value ?? '').trim().replace(/^@/, '').toLowerCase();

function liveStatus(creator) {
  const label = typeof creator?.state_label === 'string'
    ? creator.state_label.trim().toLowerCase().replace(/[_-]+/g, ' ') : '';
  if (/\b(?:offline|not|ended|stopped|inactive)\b/.test(label)) return 'offline';
  if (/\b(?:live|online|streaming)$/.test(label)) return 'live';
  return 'unknown';
}

export function createTikTokLivePoller({ store, env, fetchImpl = fetch, now = Date.now }) {
  let running = false, accountId, alertIds, listedAt, listedFor, retryAt = 0;

  async function request(path) {
    const response = await fetchImpl(eulerBase + path, {
      headers: { 'x-api-key': env.EULER_API_KEY.trim(), Accept: 'application/json' },
      signal: AbortSignal.timeout(8000), redirect: 'error'
    });
    if (response.status === 429) {
      const retryAfter = response.headers.get('retry-after');
      const delay = Number(retryAfter) * 1000;
      const date = Date.parse(retryAfter);
      retryAt = Math.max(now() + tiktokPollInterval, now() + (Number.isFinite(delay) ? delay : 0), Number.isFinite(date) ? date : 0);
    }
    if (!response.ok) throw Object.assign(Error('Euler API request failed.'), { status: response.status });
    return response.json();
  }

  async function findAlerts(creators) {
    const key = creators.join(',');
    if (alertIds && listedFor === key && now() - listedAt < alertRefreshInterval) return alertIds;
    const matched = new Map();
    const wanted = new Set(creators);
    // The Community plan holds five alerts. Check one page and optionally a second after plan changes.
    for (let page = 0; page < 2 && matched.size < wanted.size; page++) {
      const result = await request('/accounts/' + accountId + '/alerts/list?page=' + page);
      if (!Array.isArray(result.alerts)) throw Error('Unexpected Euler alert list.');
      for (const alert of result.alerts) {
        const creator = normalizeHandle(alert.alert_creator_username);
        if (alert.enabled === true && wanted.has(creator) && Number.isSafeInteger(alert.id) && alert.id > 0) {
          matched.set(creator, alert.id);
        }
      }
      if (!result.hasMore) break;
    }
    alertIds = matched;
    listedAt = now();
    listedFor = key;
    return matched;
  }

  return async function poll() {
    if (running || !eulerPollingConfigured(env) || now() < retryAt) return;
    const settings = getTikTokLiveSettings(store, env);
    if (!settings.enabled || !settings.channelId || !settings.creators.length) return;
    const creators = settings.creators.slice(0, 5);
    running = true;
    const results = [];
    try {
      if (!accountId) {
        const { account } = await request('/accounts/me');
        if (!Number.isSafeInteger(account?.id) || account.id < 1) throw Error('Unexpected Euler account response.');
        accountId = account.id;
      }
      const alerts = await findAlerts(creators);
      for (const creator of creators) {
        const alertId = alerts.get(creator);
        if (!alertId) {
          results.push({ creator, state: 'missing' });
          continue;
        }
        try {
          const result = await request('/accounts/' + accountId + '/alerts/' + alertId + '/retrieve');
          let state = result.alert?.enabled === true ? liveStatus(result.creator) : 'missing';
          if (state === 'live') {
            const roomId = result.creator.room_id;
            if (typeof roomId !== 'string' || !/^[1-9]\d{0,29}$/.test(roomId)) state = 'unknown';
            else queueTikTokLiveAlert(store, env, creator, roomId);
          }
          results.push({ creator, state });
        } catch (error) {
          if ([401, 403, 429].includes(error.status)) throw error;
          if (error.status === 404) listedAt = -Infinity;
          results.push({ creator, state: 'error' });
        }
      }
      store.set('health:tiktok-poll', { checkedAt: now(), results });
    } catch (error) {
      const status = error.status;
      const message = status === 401 || status === 403
        ? 'Euler rejected the API key. Check EULER_API_KEY and the key’s permissions.'
        : status === 429 ? 'Euler rate limited the checks. Mara will retry automatically.'
        : 'Mara could not read the Euler alert list. It will try again.';
      store.set('health:tiktok-poll', { checkedAt: now(), results, message });
      console.warn('TikTok LIVE polling: ' + message);
    } finally {
      running = false;
    }
  };
}
