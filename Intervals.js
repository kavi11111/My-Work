/**
 * Intervals: booking and scheduling problems on time ranges
 * ---------------------------------------------------------
 * Three related problems that come up in any booking system (meeting rooms,
 * delivery slots, doctor appointments, interview scheduling):
 *
 * 1. mergeIntervals(intervals)
 *    Combine overlapping or touching ranges, e.g. a person's busy blocks.
 *    Approach: sort by start, then sweep once and extend the last merged range
 *    while the next one starts before it ends.
 *    Time O(n log n), space O(n).
 *
 * 2. minRoomsRequired(meetings)
 *    The minimum number of rooms so no two meetings in the same room overlap.
 *    Approach: sort by start; keep a MinHeap of end times of rooms in use.
 *    If the earliest-ending room is free when the next meeting starts, reuse
 *    it (pop), then push the new end time. The heap's peak size is the answer.
 *    Also returns which room each meeting got.
 *    Time O(n log n), space O(n).
 *
 * 3. findCommonFreeSlots(calendars, dayStart, dayEnd, minLength)
 *    Given several people's busy times, list every gap of at least
 *    `minLength` minutes when all of them are free.
 *    Approach: flatten everyone's busy ranges, merge them (problem 1), then
 *    walk the gaps between merged ranges inside working hours.
 *    Time O(N log N) for N busy ranges in total.
 *
 * Times are minutes since midnight to keep the logic clear; ranges are
 * half-open [start, end), so a meeting ending at 10:00 does not clash with one
 * starting at 10:00.
 *
 * Run tests: node Intervals.js
 */

'use strict';

const { MinHeap } = require('./MinHeap');

function validate(intervals) {
  for (const [start, end] of intervals) {
    if (!(Number.isFinite(start) && Number.isFinite(end) && start < end)) {
      throw new RangeError(`Invalid interval [${start}, ${end})`);
    }
  }
}

function mergeIntervals(intervals) {
  validate(intervals);
  const sorted = intervals.map(([s, e]) => [s, e]).sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const [start, end] of sorted) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1]) {
      last[1] = Math.max(last[1], end);
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
}

function minRoomsRequired(meetings) {
  validate(meetings);
  const order = meetings.map((m, index) => ({ start: m[0], end: m[1], index })).sort((a, b) => a.start - b.start);
  const busyRooms = new MinHeap((a, b) => a.end - b.end); // rooms in use, earliest end on top
  const assignment = new Array(meetings.length);
  let roomCount = 0;

  for (const meeting of order) {
    let room;
    if (!busyRooms.isEmpty() && busyRooms.peek().end <= meeting.start) {
      room = busyRooms.pop().room; // reuse the room that frees up first
    } else {
      room = roomCount++;
    }
    assignment[meeting.index] = room;
    busyRooms.push({ end: meeting.end, room });
  }
  return { rooms: roomCount, assignment };
}

function findCommonFreeSlots(calendars, dayStart, dayEnd, minLength = 1) {
  const busy = mergeIntervals(calendars.flat());
  const free = [];
  let cursor = dayStart;
  for (const [start, end] of busy) {
    if (end <= dayStart) continue;
    if (start >= dayEnd) break;
    if (start - cursor >= minLength) free.push([cursor, start]);
    cursor = Math.max(cursor, end);
  }
  if (dayEnd - cursor >= minLength) free.push([cursor, dayEnd]);
  return free;
}

/** "09:30" -> 570 and back, for readable examples. */
const toMinutes = (hhmm) => {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
};
const toClock = (minutes) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

module.exports = { mergeIntervals, minRoomsRequired, findCommonFreeSlots, toMinutes, toClock };

// ---------------------------------------------------------------------------
// Tests: node Intervals.js
// ---------------------------------------------------------------------------
if (require.main === module) {
  const test = require('node:test');
  const assert = require('node:assert/strict');
  const range = (a, b) => [toMinutes(a), toMinutes(b)];

  test('merges overlapping and touching intervals, any input order', () => {
    const input = [range('13:00', '14:00'), range('09:00', '10:30'), range('10:00', '11:00'), range('11:00', '11:30')];
    const merged = mergeIntervals(input).map(([s, e]) => `${toClock(s)}-${toClock(e)}`);
    assert.deepEqual(merged, ['09:00-11:30', '13:00-14:00']);
  });

  test('does not mutate the input', () => {
    const input = [[5, 10], [1, 6]];
    mergeIntervals(input);
    assert.deepEqual(input, [[5, 10], [1, 6]]);
  });

  test('rejects empty or reversed intervals', () => {
    assert.throws(() => mergeIntervals([[10, 10]]), RangeError);
    assert.throws(() => mergeIntervals([[10, 5]]), RangeError);
  });

  test('counts the rooms needed and assigns them without clashes', () => {
    const meetings = [
      range('09:00', '10:00'),
      range('09:30', '11:00'),
      range('10:00', '10:30'), // can reuse the room freed at 10:00
      range('10:15', '11:30'),
      range('11:00', '12:00'),
    ];
    const { rooms, assignment } = minRoomsRequired(meetings);
    assert.equal(rooms, 3);

    // No two meetings in the same room overlap.
    for (let i = 0; i < meetings.length; i++) {
      for (let j = i + 1; j < meetings.length; j++) {
        if (assignment[i] !== assignment[j]) continue;
        const [a, b] = [meetings[i], meetings[j]];
        assert.ok(a[1] <= b[0] || b[1] <= a[0], `meetings ${i} and ${j} clash in room ${assignment[i]}`);
      }
    }
  });

  test('room count matches a brute-force check on random data', () => {
    for (let round = 0; round < 200; round++) {
      const meetings = Array.from({ length: 30 }, () => {
        const start = Math.floor(Math.random() * 500);
        return [start, start + 1 + Math.floor(Math.random() * 60)];
      });
      let peak = 0;
      for (let t = 0; t < 600; t++) {
        peak = Math.max(peak, meetings.filter(([s, e]) => s <= t && t < e).length);
      }
      assert.equal(minRoomsRequired(meetings).rooms, peak);
    }
  });

  test('finds 30-minute slots when three people are all free', () => {
    const recruiter = [range('09:00', '10:00'), range('12:00', '13:00')];
    const manager = [range('09:30', '11:00'), range('15:00', '16:00')];
    const candidate = [range('13:00', '13:45'), range('16:30', '18:00')];
    const slots = findCommonFreeSlots([recruiter, manager, candidate], toMinutes('09:00'), toMinutes('18:00'), 30)
      .map(([s, e]) => `${toClock(s)}-${toClock(e)}`);
    assert.deepEqual(slots, ['11:00-12:00', '13:45-15:00', '16:00-16:30']);
  });

  test('ignores busy time outside working hours', () => {
    const slots = findCommonFreeSlots([[range('07:00', '09:15'), range('17:30', '20:00')]], toMinutes('09:00'), toMinutes('18:00'));
    assert.deepEqual(slots, [range('09:15', '17:30')]);
  });
}
