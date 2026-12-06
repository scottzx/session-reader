import { callsIn, toolResults } from './calls.js';
import { readFullStepOutput } from './parsers/antigravity.js';
import { oneLine } from './util/text.js';
import { fileWrites, rawCommand, resolveWritePath } from './writes.js';
import { classifyUserTurn } from './classify.js';
/**
 * Whether a turn wrapped up — never a claim about what it achieved.
 * Every non-`completed` verdict must name the signal that produced it.
 */
function boundaryMeta(native) {
    const parts = [];
    if (native.id)
        parts.push(`turn ${native.id.slice(0, 13)}`);
    if (native.durationMs !== undefined && native.endReason === 'blocked')
        parts.push(`${native.durationMs}ms`);
    return parts.length ? `（${parts.join('，')}）` : '';
}
function assessTurn(events, native, nextPrompt, nudgeCount) {
    const evidence = [];
    let status = 'completed';
    if (!events.length && native?.endReason === 'blocked') {
        const detail = native.endDetail ? `：${native.endDetail}` : '';
        return {
            status: 'blocked',
            evidence: [`provider 以 blocked 结束了该轮${boundaryMeta(native)}${detail}，无落盘对话事件`],
        };
    }
    const assistantTail = [...events].reverse().find((event) => event.kind === 'assistant' && event.text?.trim());
    const nonUser = events.filter((event) => event.kind !== 'user');
    const openCalls = events.filter((event) => event.kind === 'tool_call' &&
        (event.callId ? !toolResults(events, event).length : !events.some((other) => other.kind === 'tool_result' && other.index > event.index)));
    const last = events.at(-1);
    if (!nonUser.length) {
        status = 'no_response';
        evidence.push('该轮除用户消息外没有任何助理事件');
    }
    if (native && !native.completed) {
        if (native.endReason === 'blocked') {
            status = 'blocked';
            evidence.push(`provider 以 blocked 结束了该轮${boundaryMeta(native)}${native.endDetail ? `：${native.endDetail}` : ''}`);
        }
        else if (native.endReason) {
            status = native.endReason === 'interrupted' ? 'interrupted' : 'unfinished';
            evidence.push(`provider 以 ${native.endReason} 结束了该轮${boundaryMeta(native)}${native.endDetail ? `：${native.endDetail}` : ''}`);
        }
        else {
            status = 'unfinished';
            evidence.push(`provider 记录了 task_started 但没有配对的 task_complete${native.id ? `（turn ${native.id.slice(0, 13)}）` : ''}`);
        }
    }
    if (openCalls.length) {
        if (status === 'completed')
            status = 'interrupted';
        evidence.push(`事件 #${openCalls[0].index} 的工具调用没有对应结果`);
    }
    if (last?.kind === 'tool_result' && (last.exitCode ?? 0) !== 0 && !assistantTail) {
        if (status === 'completed')
            status = 'failed_tail';
        evidence.push(`以 exit ${last.exitCode} 的结果收尾，其后没有助理回复`);
    }
    if (nudgeCount > 0) {
        if (status === 'completed')
            status = 'nudged';
        evidence.push(`下一轮是纯推进指令${nudgeCount > 1 ? `，连续 ${nudgeCount} 次` : ''}（"${nextPrompt?.text?.trim().slice(0, 20) ?? ''}"）`);
    }
    return { status, evidence };
}
/**
 * Turn boundaries from the user messages that open them.
 *
 * Split out from `turnStarts` so the index path can feed it the same indices
 * straight from SQL without materializing the session: a `T` printed by
 * `search` then means exactly what a `T` printed by `turns` means.
 */
export function turnStartsFrom(userEventIndices, eventCount) {
    const starts = [...userEventIndices];
    if (!starts.length)
        return eventCount ? [0] : [];
    // Anything before the first user message belongs to turn 1.
    if (starts[0] !== 0 && eventCount)
        starts[0] = 0;
    return starts;
}
/**
 * Tile the session into turns: real user-event ranges plus any eventless
 * `blocked` boundaries reported natively by the provider (e.g. DSH rejecting
 * an archived session before persisting a `user/message`).
 */
function buildTurnSlots(session) {
    const baseStarts = turnStartsFrom(session.turns.filter((turn) => turn.kind === 'user' && turn.text?.trim()).map((turn) => turn.index), session.turns.length);
    const realSlots = baseStarts.map((start, i) => {
        const end = (baseStarts[i + 1] ?? session.turns.length) - 1;
        return { start, end, events: session.turns.slice(start, end + 1), boundaries: [] };
    });
    const nativeIdToSlot = new Map();
    for (let i = 0; i < realSlots.length; i++) {
        for (const event of realSlots[i].events) {
            const nativeId = event.source?.nativeTurnId;
            if (nativeId && !nativeIdToSlot.has(nativeId))
                nativeIdToSlot.set(nativeId, i);
        }
    }
    const hasNativeTurnIds = nativeIdToSlot.size > 0;
    const startTimes = realSlots.map((slot) => slot.events[0]?.timestamp);
    const orphansByInsert = new Map();
    for (const boundary of session.stats.turnBoundaries) {
        if (boundary.id && nativeIdToSlot.has(boundary.id)) {
            realSlots[nativeIdToSlot.get(boundary.id)].boundaries.push(boundary);
            continue;
        }
        if (boundary.endReason === 'blocked') {
            const at = boundary.startedAt ? Date.parse(boundary.startedAt) : NaN;
            const ended = boundary.endedAt ? Date.parse(boundary.endedAt) : NaN;
            // When nativeTurnIds are absent, check if a user turn actually began within this blocked window.
            let matchedReal = -1;
            if (!hasNativeTurnIds && Number.isFinite(at)) {
                matchedReal = startTimes.findIndex((start) => {
                    if (!start)
                        return false;
                    const ms = Date.parse(start);
                    return ms >= at && (!Number.isFinite(ended) || ms <= ended);
                });
            }
            if (matchedReal !== -1) {
                realSlots[matchedReal].boundaries.push(boundary);
                continue;
            }
            let insertAt = realSlots.length;
            if (Number.isFinite(at)) {
                const after = startTimes.findIndex((start) => start !== undefined && Date.parse(start) > at);
                if (after !== -1)
                    insertAt = after;
            }
            const bucket = orphansByInsert.get(insertAt) ?? [];
            bucket.push(boundary);
            orphansByInsert.set(insertAt, bucket);
            continue;
        }
        // Providers like Codex fire `task_started` slightly before the first event
        // of the turn it opens, so assign unmatched boundaries by timestamp.
        if (!boundary.startedAt || !realSlots.length)
            continue;
        const at = Date.parse(boundary.startedAt);
        let owner = startTimes.findIndex((start) => start !== undefined && Date.parse(start) >= at);
        if (owner === -1)
            owner = realSlots.length - 1;
        realSlots[owner].boundaries.push(boundary);
    }
    if (!orphansByInsert.size)
        return realSlots;
    const merged = [];
    for (let i = 0; i <= realSlots.length; i++) {
        const orphans = orphansByInsert.get(i);
        if (orphans) {
            const anchor = i < realSlots.length ? realSlots[i].start : session.turns.length;
            for (const boundary of orphans) {
                merged.push({ start: anchor, end: anchor - 1, events: [], boundaries: [boundary] });
            }
        }
        if (i < realSlots.length)
            merged.push(realSlots[i]);
    }
    return merged;
}
/**
 * Turn boundaries: user-message starts plus any eventless `blocked` turns so
 * `turnNoAt` and `summarizeTurns` always agree on turn numbering.
 */
export function turnStarts(session) {
    return buildTurnSlots(session).map((slot) => slot.start);
}
/**
 * The turn (1-based) an event index falls in, or 0 when it falls before the
 * first one. Turns tile the event stream, so "the last start at or before the
 * index" is the whole rule.
 */
export function turnNoAt(starts, index) {
    let lo = 0;
    let hi = starts.length - 1;
    let found = 0;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (starts[mid] <= index) {
            found = mid + 1;
            lo = mid + 1;
        }
        else {
            hi = mid - 1;
        }
    }
    return found;
}
export function summarizeTurns(session) {
    const slots = buildTurnSlots(session);
    const workspace = session.ref.workspace;
    return slots.map((slot, i) => {
        const { start, end, events, boundaries: owned } = slot;
        const files = new Set();
        let commands = 0;
        let errors = 0;
        for (const event of events) {
            for (const write of fileWrites(event))
                files.add(resolveWritePath(write, workspace));
            if (rawCommand(event))
                commands++;
            if (event.kind === 'tool_result' && event.isError)
                errors++;
        }
        const prompt = events.find((event) => event.kind === 'user' && event.text?.trim());
        // Count the run of pure "keep going" messages that follows this turn.
        let nudgeCount = 0;
        for (let k = i + 1; k < slots.length; k++) {
            const next = slots[k].events[0];
            if (next?.kind === 'user' && next.text && classifyUserTurn(next.text) === 'nudge')
                nudgeCount++;
            else
                break;
        }
        const nextPrompt = slots[i + 1]?.events[0];
        const outcome = [...events].reverse().find((event) => event.kind === 'assistant' && event.text?.trim());
        // A turn is only as finished as its least finished declared boundary.
        const native = owned.find((boundary) => !boundary.completed) ?? owned[0];
        const startedAt = events[0]?.timestamp ?? native?.startedAt;
        const endedAt = events.at(-1)?.timestamp ?? native?.endedAt;
        const durationMs = (owned.length === 1 ? native?.durationMs : undefined) ??
            (startedAt && endedAt ? Math.max(0, Date.parse(endedAt) - Date.parse(startedAt)) || undefined : undefined);
        const { status, evidence } = assessTurn(events, native, nextPrompt, nudgeCount);
        const promptText = oneLine(prompt?.text, 120)
            || (native?.prompt ? `（未落盘）${oneLine(native.prompt, 112)}` : '')
            || (status === 'blocked' && !events.length ? '（被阻断，无用户消息）' : '（无用户消息）');
        return {
            no: i + 1,
            status,
            evidence,
            nudgeCount,
            startedAt,
            endedAt,
            ...(durationMs !== undefined ? { durationMs } : {}),
            prompt: promptText,
            events: [start, end],
            eventCount: events.length,
            files: [...files],
            commands,
            errors,
            toolCount: callsIn(events).length,
            nativeTurnIds: [...new Set([...owned.map((boundary) => boundary.id), ...events.map((event) => event.source?.nativeTurnId)].filter((id) => !!id))],
            outcome: oneLine(outcome?.text ?? native?.lastMessage, 120),
        };
    });
}
export function turnDetail(session, turnNo) {
    const summaries = summarizeTurns(session);
    const summary = summaries[turnNo - 1];
    if (!summary)
        throw new Error(`no turn ${turnNo} (session has ${summaries.length})`);
    return { summary, events: session.turns.slice(summary.events[0], summary.events[1] + 1) };
}
/**
 * How many events one `--event` spec may expand to. Reading a tool call with
 * its result and the assistant's verdict takes three; a spec asking for
 * hundreds wanted `turn <n>` instead, and silently truncating would be worse
 * than saying so.
 */
export const MAX_EVENT_SPAN = 50;
/**
 * `214`, `214-218`, `214,216,218` and any mix, as ascending unique indices.
 *
 * Ranges are clipped to the session — asking for `210-999` on a 300-event
 * session is a reasonable way to say "to the end" — while a bare index is left
 * alone so an out-of-range one still errors naming the number that was typed.
 */
export function parseEventSpec(spec, eventCount) {
    const indices = new Set();
    for (const part of spec.split(',').map((piece) => piece.trim()).filter(Boolean)) {
        const range = /^(\d+)\s*[-–]\s*(\d+)$/.exec(part);
        if (range) {
            const [from, to] = [Number(range[1]), Number(range[2])].sort((a, b) => a - b);
            for (let i = Math.max(0, from); i <= Math.min(to, eventCount - 1); i++)
                indices.add(i);
            continue;
        }
        if (!/^\d+$/.test(part)) {
            throw new Error(`--event 无法解析：${part}（用 214、214-218 或 214,216,218）`);
        }
        indices.add(Number(part));
    }
    if (!indices.size)
        throw new Error(`--event ${spec} 不含该会话的任何事件（0–${eventCount - 1}）`);
    if (indices.size > MAX_EVENT_SPAN) {
        throw new Error(`--event ${spec} 展开为 ${indices.size} 个事件，超过上限 ${MAX_EVENT_SPAN}；` +
            `缩小区间，或用 1session turn <id> <轮次> 看整轮概要`);
    }
    return [...indices].sort((a, b) => a - b);
}
/** `eventDetail` over a spec: `214`, `214-218`, `214,216,218`. */
export async function eventDetails(session, spec) {
    const indices = parseEventSpec(spec, session.turns.length);
    const details = [];
    for (const index of indices)
        details.push(await eventDetail(session, index));
    return details;
}
/**
 * Tier three: one event with its untruncated payload. Antigravity shortens long
 * step output in the transcript and keeps the full copy under `steps/<n>/`.
 */
export async function eventDetail(session, eventIndex) {
    const event = session.turns[eventIndex];
    if (!event)
        throw new Error(`no event ${eventIndex} (session has ${session.turns.length})`);
    if (event.fullText !== undefined || !event.truncated || session.ref.provider !== 'antigravity' || event.sourceIndex === undefined) {
        return { ...event };
    }
    const full = await readFullStepOutput(session.ref.path, event.sourceIndex);
    return full
        ? { ...event, fullText: full }
        : { ...event, truncationNote: `transcript 已截断，steps/${event.sourceIndex}/output.txt 不存在` };
}
