// First-party usage analytics for Capacitor + Supabase apps: a port of Lanuki's
// client (ADR-157) without React, Capacitor or i18n imports. Everything the app
// knows (storage, platform, version, language, Supabase, when the app goes to
// the background) is passed in.
//
// - track() returns at once and never throws: events go to a queue that is kept
//   in the app's storage and sent in batches through the `track_events(p_device
//   uuid, p_events jsonb)` RPC, also before signing in (the account comes from
//   the token on the server, never from the phone).
// - A batch is sent 8 s after the last event, as soon as a full batch is
//   queued, when the app goes to the background and whenever the app calls
//   flush(). Failures stay queued; a phone offline for long keeps the newest
//   2000 events.
// - A session id groups what happens in one use of the app: after 30 minutes
//   in the background the next use gets a new one.
// - Off (setEnabled(false), the "share usage" switch): the queue is dropped and
//   nothing else is stored or sent until it is switched on again.
import { isValidEventName, trimProps } from './props.js';
export { EVENT_NAME, isValidEventName, propsBytes, trimProps } from './props.js';
/** A route as an event: uuids, @handles and numeric segments out; at most 80 characters. */
export const screenName = (path) => path
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':id')
    .replace(/\/@[^/]+/, '/@:handle')
    .replace(/\/\d+(?=\/|$)/g, '/:n')
    .slice(0, 80) || '/';
/** Lowercase v4 uuid (what track_events expects as session). */
export const randomUuid = () => {
    const c = globalThis.crypto;
    if (c?.randomUUID)
        return c.randomUUID().toLowerCase();
    const bytes = new Uint8Array(16);
    if (c?.getRandomValues)
        c.getRandomValues(bytes);
    else
        for (let i = 0; i < 16; i++)
            bytes[i] = Math.floor(Math.random() * 256);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};
/** AnalyticsStorage over a Web Storage (localStorage by default), as JSON. */
export const webStorage = (storage) => {
    const target = () => storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
    return {
        load: key => {
            const raw = target()?.getItem(key);
            return raw ? JSON.parse(raw) : null;
        },
        save: (key, value) => target()?.setItem(key, JSON.stringify(value)),
    };
};
const isEvent = (value) => {
    const e = value;
    return !!e && typeof e === 'object' && isValidEventName(e.name) && typeof e.at === 'string' && typeof e.session === 'string';
};
const removeSubscription = (subscription) => {
    void Promise.resolve(subscription)
        .then(handle => {
        if (typeof handle === 'function')
            handle();
        else if (handle && typeof handle === 'object' && typeof handle.remove === 'function')
            return handle.remove();
    })
        .catch(() => undefined);
};
const pageLifecycle = (state) => {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function')
        return null;
    return callback => {
        const onVisibility = () => {
            if (document.visibilityState === state)
                callback();
        };
        document.addEventListener('visibilitychange', onVisibility);
        const onPageHide = () => callback();
        if (state === 'hidden' && typeof window !== 'undefined')
            window.addEventListener('pagehide', onPageHide);
        return () => {
            document.removeEventListener('visibilitychange', onVisibility);
            if (state === 'hidden' && typeof window !== 'undefined')
                window.removeEventListener('pagehide', onPageHide);
        };
    };
};
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// A URL's query string, up to its end or a stack frame's :line:col.
const QUERY_STRING = /\?[^\s'")\]]*?(?=:\d+(?::\d+)?(?=[\s'")\]]|$)|[\s'")\]]|$)/g;
// 32+ characters of base64url-ish text with letters and digits: a JWT, an API
// key, a signed-URL token, a uuid (a word repeated is not one).
const LONG_TOKEN = /(?<![A-Za-z0-9_\-.])(?=[A-Za-z0-9_\-.]*\d)(?=[A-Za-z0-9_\-.]*[A-Za-z])[A-Za-z0-9_\-.]{32,}(?![A-Za-z0-9_\-.])/g;
const EXTENSION_SCRIPT = /(?:chrome|moz|safari-web|ms-browser)-extension:\/\//;
/** Text that is safe to send: emails, URL query strings and long tokens out. */
export const redactErrorText = (text) => text.replace(EMAIL, '[email]').replace(QUERY_STRING, '').replace(LONG_TOKEN, '[token]');
const MAX_MESSAGE = 200;
const MAX_STACK = 400;
const MAX_SOURCE = 120;
const MAX_CODE = 40;
const typeOf = (value) => {
    if (value === null)
        return 'null';
    if (typeof value !== 'object' && typeof value !== 'function')
        return typeof value;
    if (Array.isArray(value))
        return 'array';
    const name = value.constructor?.name;
    if (typeof name === 'string' && name && name !== 'Object')
        return name;
    const own = value.name;
    return typeof own === 'string' && own ? own : 'object';
};
const codeOf = (value) => {
    if (!value || typeof value !== 'object')
        return undefined;
    const { code, status } = value;
    const pick = typeof code === 'string' || typeof code === 'number' ? code : status;
    if (typeof pick === 'number' && Number.isFinite(pick))
        return String(pick);
    if (typeof pick === 'string' && pick)
        return redactErrorText(pick).slice(0, MAX_CODE);
    return undefined;
};
const stackOf = (value, message) => {
    const stack = value && typeof value === 'object' ? value.stack : undefined;
    if (typeof stack !== 'string' || !stack.trim())
        return undefined;
    const lines = stack
        .split('\n')
        .map(line => line.trim())
        .filter(Boolean);
    // V8 repeats "Name: message" as the first line; keep only the frames.
    const frames = lines[0] && message.startsWith(lines[0].slice(0, 40)) ? lines.slice(1) : lines;
    const text = frames.slice(0, 4).join('\n');
    return text ? redactErrorText(text).slice(0, MAX_STACK) : undefined;
};
const messageOf = (value) => {
    if (value instanceof Error)
        return value.message ? `${value.name}: ${value.message}` : `${value.name} (empty message)`;
    if (typeof value === 'string')
        return value || '(empty string)';
    if (value === null || value === undefined)
        return String(value);
    if (typeof value !== 'object')
        return String(value);
    const { message, name } = value;
    if (typeof message === 'string') {
        const prefix = typeof name === 'string' && name ? `${name}: ` : '';
        return message ? `${prefix}${message}` : `${typeOf(value)} (empty message)`;
    }
    if (typeof Event !== 'undefined' && value instanceof Event) {
        const target = value.target;
        const on = typeof target?.tagName === 'string' ? target.tagName.toLowerCase() : target?.constructor?.name;
        return `${value.type} event${typeof on === 'string' && on ? ` on ${on}` : ''}`;
    }
    if (Array.isArray(value))
        return `array(${value.length})`;
    const keys = Object.keys(value);
    return `object{${keys.slice(0, 8).join(',')}}`;
};
/** A thrown value (an Error, a string, a Supabase error object, an Event…) as the props of an `error` event. */
export const describeError = (value, kind, where) => {
    let message = 'unknown';
    try {
        message = redactErrorText(messageOf(value)) || 'unknown';
    }
    catch {
        // A getter that throws, a proxy…: the type still tells something.
    }
    const report = { message: message.slice(0, MAX_MESSAGE), where: where.slice(0, 80), kind, type: 'unknown' };
    try {
        report.type = typeOf(value).slice(0, 60);
        const code = codeOf(value);
        if (code !== undefined)
            report.code = code;
        const stack = stackOf(value, message);
        if (stack)
            report.stack = stack;
    }
    catch {
        // Same: never let describing an error throw.
    }
    return report;
};
const sourceOf = (event) => {
    if (typeof event.filename !== 'string' || !event.filename)
        return undefined;
    const file = redactErrorText(event.filename);
    const position = typeof event.lineno === 'number' && event.lineno ? `:${event.lineno}${typeof event.colno === 'number' ? `:${event.colno}` : ''}` : '';
    return `${file}${position}`.slice(0, MAX_SOURCE);
};
/** Thrown by a browser extension's script, not by the app. */
const fromExtension = (report) => EXTENSION_SCRIPT.test(`${report.source ?? ''}\n${report.stack ?? ''}`);
export const createAnalytics = (config) => {
    const rpc = config.rpc ?? 'track_events';
    const deviceKey = config.keys?.device ?? 'analytics:device';
    const queueKey = config.keys?.queue ?? 'analytics:queue';
    const flushAfterMs = config.flushAfterMs ?? 8000;
    const maxQueue = Math.max(1, config.maxQueue ?? 2000);
    const batchSize = Math.min(100, Math.max(1, config.batch ?? 100));
    const sessionGapMs = config.sessionGapMs ?? 30 * 60_000;
    const maxPropsBytes = config.maxPropsBytes ?? 1800;
    const storage = config.storage ?? null;
    let session = randomUuid();
    let enabled = true;
    let version = null;
    let queue = [];
    let timer = null;
    let sending = null;
    let backgroundAt = null;
    let device = null;
    const versionless = new Set();
    const sessionListeners = new Set();
    const subscriptions = [];
    const load = async (key) => {
        if (!storage)
            return null;
        try {
            return await storage.load(key);
        }
        catch {
            return null;
        }
    };
    const save = async (key, value) => {
        if (!storage)
            return;
        try {
            await storage.save(key, value);
        }
        catch {
            // Kept in memory; saved with the next change.
        }
    };
    // What was left from earlier runs goes first; what this run tracked meanwhile, after.
    const loaded = load(queueKey).then(saved => {
        if (!enabled)
            return;
        const earlier = Array.isArray(saved) ? saved.filter(isEvent) : [];
        queue = [...earlier, ...queue].slice(-maxQueue);
    });
    const enabledKnown = Promise.resolve()
        .then(() => (config.isEnabled ? config.isEnabled() : true))
        .then(on => {
        if (on === false)
            setEnabled(false);
    }, () => undefined);
    const ready = Promise.all([loaded, enabledKnown]);
    void Promise.resolve()
        .then(() => config.getVersion?.())
        .then(value => {
        version = value ? String(value) : null;
        versionless.forEach(event => {
            event.v = version;
        });
        versionless.clear();
    }, () => versionless.clear());
    const persist = () => void ready.then(() => save(queueKey, enabled ? queue : []));
    const platform = () => {
        try {
            return typeof config.platform === 'function' ? config.platform() : config.platform;
        }
        catch {
            return '';
        }
    };
    const language = () => {
        try {
            return config.getLanguage?.() ?? '';
        }
        catch {
            return '';
        }
    };
    const newSession = () => {
        session = randomUuid();
        sessionListeners.forEach(listener => listener());
    };
    const rotateIfAway = () => {
        if (backgroundAt !== null && Date.now() - backgroundAt >= sessionGapMs) {
            newSession();
            return true;
        }
        return false;
    };
    const schedule = (ms) => {
        if (timer)
            clearTimeout(timer);
        timer = setTimeout(() => {
            timer = null;
            void flush();
        }, ms);
    };
    const warned = new Set();
    const track = (name, props = {}) => {
        try {
            if (!enabled)
                return;
            if (!isValidEventName(name)) {
                if (!warned.has(String(name))) {
                    warned.add(String(name));
                    console.warn(`[app-kit] analytics: invalid event name "${String(name)}" (must match ^[a-z][a-z0-9_]{0,59}$)`);
                }
                return;
            }
            // An event while still in the background (a finished upload…) after a long gap starts a new session.
            if (rotateIfAway())
                backgroundAt = Date.now();
            const event = {
                name,
                at: new Date().toISOString(),
                session,
                props: trimProps(props, maxPropsBytes),
                v: version,
                platform: platform().slice(0, 20),
                lang: language().slice(0, 10),
            };
            if (version === null)
                versionless.add(event);
            queue = [...queue, event].slice(-maxQueue);
            persist();
            schedule(queue.length >= batchSize ? 0 : flushAfterMs);
        }
        catch {
            // Analytics never breaks the app.
        }
    };
    const deviceId = async () => {
        if (device)
            return device;
        const known = await load(deviceKey);
        if (device)
            return device;
        if (typeof known === 'string' && /^[0-9a-f-]{36}$/i.test(known)) {
            device = known;
            return device;
        }
        device = randomUuid();
        await save(deviceKey, device);
        return device;
    };
    const send = async () => {
        try {
            await ready;
            if (!enabled || !queue.length)
                return;
            const supabase = await config.getSupabase();
            if (!supabase)
                return;
            const id = await deviceId();
            while (enabled && queue.length) {
                const batch = queue.slice(0, batchSize);
                const { error } = await supabase.rpc(rpc, { p_device: id, p_events: batch });
                if (error)
                    return;
                // Off while sending: the queue is already empty.
                if (!enabled)
                    return;
                const sent = new Set(batch);
                queue = queue.filter(event => !sent.has(event));
                await save(queueKey, queue);
            }
        }
        catch {
            // Offline or no backend: tried again next time.
        }
    };
    const flush = () => {
        if (!enabled)
            return Promise.resolve();
        sending ??= send().finally(() => {
            sending = null;
        });
        return sending;
    };
    function setEnabled(on) {
        enabled = on;
        if (!on) {
            if (timer)
                clearTimeout(timer);
            timer = null;
            queue = [];
            versionless.clear();
            void save(queueKey, []);
        }
    }
    const onBackground = config.onBackground === undefined ? pageLifecycle('hidden') : config.onBackground;
    const onForeground = config.onForeground === undefined ? pageLifecycle('visible') : config.onForeground;
    const subscribe = (hook, callback) => {
        if (!hook)
            return;
        try {
            subscriptions.push(hook(callback));
        }
        catch {
            // No lifecycle: flushes on the timer and when the app asks.
        }
    };
    subscribe(onBackground, () => {
        backgroundAt ??= Date.now();
        void flush();
    });
    subscribe(onForeground, () => {
        rotateIfAway();
        backgroundAt = null;
    });
    const captureErrors = (options = {}) => {
        const target = options.target === undefined ? (typeof window !== 'undefined' ? window : null) : options.target;
        if (!target)
            return () => undefined;
        const maxPerSession = options.maxPerSession ?? 20;
        let seen = new Set();
        const resetSeen = () => {
            seen = new Set();
        };
        sessionListeners.add(resetSeen);
        const where = () => {
            try {
                if (options.where)
                    return options.where();
                return typeof location !== 'undefined' ? screenName(location.pathname) : '';
            }
            catch {
                return '';
            }
        };
        const report = (raw, kind, source) => {
            const details = describeError(raw, kind, where());
            if (source)
                details.source = source;
            // Not ours: a browser extension injected into the page.
            if (fromExtension(details))
                return;
            const key = `${details.message}\n${details.where}`;
            if (seen.has(key) || seen.size >= maxPerSession)
                return;
            seen.add(key);
            track('error', details);
        };
        const onError = (event) => {
            const e = event;
            report(e.error ?? e.message, 'exception', sourceOf(e));
        };
        const onRejection = (event) => report(event.reason, 'rejection');
        target.addEventListener('error', onError);
        target.addEventListener('unhandledrejection', onRejection);
        return () => {
            target.removeEventListener('error', onError);
            target.removeEventListener('unhandledrejection', onRejection);
            sessionListeners.delete(resetSeen);
        };
    };
    return {
        track,
        flush,
        setEnabled,
        isEnabled: () => enabled,
        screenName,
        captureErrors,
        sessionId: () => session,
        deviceId,
        dispose: () => {
            if (timer)
                clearTimeout(timer);
            timer = null;
            subscriptions.splice(0).forEach(removeSubscription);
            sessionListeners.clear();
        },
    };
};
