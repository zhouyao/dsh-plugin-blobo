// Native Cordis plugin for DeepSeek Harness (DSH).
// Subscribes to `session/event` / `session/disposed` and POSTs the agent state
// to the local Blobo bridge (agent/agent_bridge.gd, POST /event).
// Zero dependencies, fire-and-forget: when Blobo is closed or restarting the
// request is dropped silently, so DSH is never blocked or disturbed.
//
// Only state / source / project are reported; bubble text is mapped by the bridge.
//
// Install:
//   - GitHub: Plugins -> Add plugin -> https://github.com/zhouyao/dsh-plugin-blobo
//   - Local tarball: Plugins -> Add plugin -> point it at blobo-dsh.tgz
//   - Manual: copy package.json + cordis.patch.yml + index.js into the profile's plugin directory
// Port: config.port ?? BLOBO_PORT ?? 27422.
//
// State mapping (same verified event types as the KuroCat DSH plugin):
//   turn/start -> thinking
//   tool/call -> working (ask-user tools -> waiting)
//   tool/result -> data.error -> error, otherwise back to working/thinking
//   approval/asked -> waiting; approval/decided -> restore
//   turn/end -> blocked -> waiting / aborted -> idle / completed -> done / other -> error
//   session/disposed -> idle and cleanup

import http from 'node:http';

export const name = 'blobo-dsh';
export const inject = [];

const DEFAULT_PORT = 27422;
const HEARTBEAT_MS = 25000;

function resolvePort(config) {
  const raw = Number(config?.port ?? process.env.BLOBO_PORT ?? DEFAULT_PORT);
  return Number.isInteger(raw) && raw >= 1024 && raw <= 65535 ? raw : DEFAULT_PORT;
}

function postEvent(port, payload) {
  try {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: '/event',
      method: 'POST',
      timeout: 350,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': body.length,
        Connection: 'close',
      },
    }, (res) => {
      res.resume();
    });
    req.on('error', () => {});
    req.on('timeout', () => req.destroy());
    req.end(body);
  } catch {
    // Blobo is offline or restarting: stay silent and never disturb DSH.
  }
}

function cleanShort(value, maxLen) {
  const s = String(value ?? '').replace(/\s+/gu, ' ').trim();
  if (!s) return '';
  return s.length <= maxLen ? s : `${s.slice(0, Math.max(1, maxLen - 1))}…`;
}

function projectNameOf(session, event) {
  const candidates = [
    event?.data?.projectName,
    session?.cwd,
    session?.context?.cwd,
    session?.header?.cwd,
    event?.data?.cwd,
    session?.title,
    session?.name,
    session?.header?.title,
    session?.header?.name,
  ];
  for (const c of candidates) {
    const s = String(c ?? '').trim();
    if (!s) continue;
    const parts = s.split(/[\\/]/u).filter(Boolean);
    const name = cleanShort(parts.length > 1 ? parts.at(-1) : s, 20);
    if (name) return name;
  }
  return undefined;
}

function sessionIdOf(session) {
  return String(session?.header?.id ?? session?.id ?? 'default');
}

function isSubagent(session) {
  return session?.header?.origin === 'subagent'
    || Number(session?.header?.delegationDepth ?? 0) > 0;
}

function isUserQuestionTool(toolName) {
  const lower = String(toolName ?? '').toLowerCase();
  return lower.includes('ask_user')
    || lower.includes('askuser')
    || lower.includes('user_question')
    || lower.includes('request_user_input')
    || lower.includes('exit_plan_mode')
    || lower === 'ask_question';
}

function toolCallIdOf(event, fallback) {
  return String(event?.data?.id ?? event?.data?.callId ?? event?.data?.toolCallId ?? fallback ?? '');
}

export function apply(ctx, config = {}) {
  const port = resolvePort(config);
  const includeSubagents = config?.includeSubagents === true;
  const eventCtx = ctx.root ?? ctx;
  const sessions = new Map();

  const getRecord = (session, event) => {
    const id = sessionIdOf(session);
    let rec = sessions.get(id);
    if (!rec) {
      rec = {
        id,
        project: undefined,
        turnActive: false,
        openTools: new Map(),
        waitingCallId: undefined,
        waitingApprovalId: undefined,
        lastStatus: 'idle',
        lastPayload: null,
        lastSentAt: 0,
      };
      sessions.set(id, rec);
    }
    const proj = projectNameOf(session, event);
    if (proj) rec.project = proj;
    return rec;
  };

  const emitFor = (rec, state) => {
    const payload = {
      state,
      source: 'dsh',
      project: rec.project,
    };
    rec.lastStatus = state;
    rec.lastPayload = (state === 'working' || state === 'thinking' || state === 'waiting') ? payload : null;
    rec.lastSentAt = Date.now();
    postEvent(port, payload);
  };

  const handleSessionEvent = (session, event) => {
    if (!event || typeof event.type !== 'string') return;
    if (!includeSubagents && isSubagent(session)) return;
    const rec = getRecord(session, event);

    switch (event.type) {
      case 'turn/start': {
        rec.turnActive = true;
        rec.openTools.clear();
        rec.waitingCallId = undefined;
        rec.waitingApprovalId = undefined;
        emitFor(rec, 'thinking');
        break;
      }
      case 'step/start':
      case 'assistant/chunk':
      case 'assistant/message': {
        // thinking heartbeat throttle: skip re-sending the same state within 25s
        // (the bridge dedupes as well; this only saves POSTs).
        if (!rec.turnActive || rec.openTools.size > 0 || rec.waitingApprovalId) return;
        if (rec.lastStatus === 'thinking' && Date.now() - rec.lastSentAt < HEARTBEAT_MS) return;
        emitFor(rec, 'thinking');
        break;
      }
      case 'tool/call': {
        rec.turnActive = true;
        const callId = toolCallIdOf(event, `seq-${event.seq ?? Date.now()}`);
        const toolName = String(event.data?.name ?? event.data?.message?.name ?? 'tool');
        rec.openTools.set(callId, toolName);
        if (isUserQuestionTool(toolName)) {
          rec.waitingCallId = callId;
          emitFor(rec, 'waiting');
        } else {
          emitFor(rec, 'working');
        }
        break;
      }
      case 'tool/result': {
        const callId = toolCallIdOf(event);
        if (callId) rec.openTools.delete(callId);
        if (callId && callId === rec.waitingCallId) rec.waitingCallId = undefined;
        if (event.data?.error) {
          emitFor(rec, 'error');
          return;
        }
        if (rec.openTools.size > 0) {
          emitFor(rec, 'working');
        } else if (rec.turnActive) {
          emitFor(rec, 'thinking');
        }
        break;
      }
      case 'approval/asked': {
        rec.waitingApprovalId = String(event.data?.id ?? '') || 'pending';
        emitFor(rec, 'waiting');
        break;
      }
      case 'approval/decided': {
        rec.waitingApprovalId = undefined;
        if (!rec.turnActive) return;
        if (rec.openTools.size > 0) {
          emitFor(rec, 'working');
        } else {
          emitFor(rec, 'thinking');
        }
        break;
      }
      case 'turn/end': {
        rec.turnActive = false;
        rec.openTools.clear();
        rec.waitingCallId = undefined;
        rec.waitingApprovalId = undefined;
        const kind = String(event.data?.reason?.kind ?? 'completed');
        if (kind === 'blocked') {
          emitFor(rec, 'waiting');
        } else if (kind === 'aborted') {
          emitFor(rec, 'idle');
        } else if (kind === 'completed') {
          emitFor(rec, 'done');
        } else {
          emitFor(rec, 'error');
        }
        break;
      }
      default:
        break;
    }
  };

  const offEvent = eventCtx.on('session/event', (session, event) => {
    try {
      handleSessionEvent(session, event);
    } catch {}
  }, { global: true });

  const offDisposed = eventCtx.on('session/disposed', (session) => {
    try {
      const id = sessionIdOf(session);
      const rec = sessions.get(id);
      if (rec) {
        sessions.delete(id);
        emitFor(rec, 'idle');
      }
    } catch {}
  }, { global: true });

  // Heartbeat: repost the last active state during long reasoning or slow commands,
  // so the Blobo 120s waiting / 600s walking fallbacks never retire the pet mid-task.
  const heartbeat = setInterval(() => {
    const now = Date.now();
    for (const rec of sessions.values()) {
      if (rec.turnActive && rec.lastPayload && now - rec.lastSentAt >= HEARTBEAT_MS - 1000) {
        rec.lastSentAt = now;
        postEvent(port, { ...rec.lastPayload });
      }
    }
  }, HEARTBEAT_MS);
  heartbeat.unref?.();

  ctx.on('dispose', () => {
    clearInterval(heartbeat);
    offEvent?.();
    offDisposed?.();
    for (const rec of sessions.values()) {
      if (rec.turnActive) {
        emitFor(rec, 'idle');
      }
    }
    sessions.clear();
  });
}
