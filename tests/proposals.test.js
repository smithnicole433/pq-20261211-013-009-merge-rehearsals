import assert from 'node:assert/strict';
import {test} from 'node:test';
import {programme} from '../programme/mix.js';
import {mergeReview, trackEdits, brief} from '../programme/proposals.js';
import {local, measured} from './harness.js';

function choices(plan, patch) {
  return plan.tracks.map(track => ({...brief(track), ...(patch[track.role] ?? {})}));
}

function proposal(id, author, baseRevision, base, tracks) {
  return {id, author, baseRevision, base, tracks, plan: programme('arch', tracks), rehearsal: null};
}

test('proposals on different tracks merge into one candidate with both edits retained', () => {
  const base = programme('arch');
  const left = choices(base, {signal: {pan: -60}});
  const louder = choices(base, {texture: {level: 80}});
  const review = mergeReview('arch', 0, base, [
    proposal('p1', '甲', 0, base, left),
    proposal('p2', '乙', 0, base, louder),
  ]);
  assert.deepEqual(review.conflicts, []);
  assert.equal(review.candidates.length, 1);
  const candidate = review.candidates[0];
  assert.deepEqual(candidate.includedProposalIds, ['p1', 'p2']);
  const signal = candidate.plan.tracks.find(track => track.role === 'signal');
  const texture = candidate.plan.tracks.find(track => track.role === 'texture');
  assert.equal(signal.pan, -60);
  assert.equal(texture.level, 80);
  assert.deepEqual(candidate.sources.map(source => [source.role, source.proposalId]),
    [['signal', 'p1'], ['texture', 'p2']]);
  // 候选指纹既不等于基线，也不等于任何单份提案
  assert.notEqual(candidate.fingerprint, base.fingerprint);
  assert.notEqual(candidate.fingerprint, programme('arch', left).fingerprint);
  assert.notEqual(candidate.fingerprint, programme('arch', louder).fingerprint);
});

test('competing edits on the same track are flagged as conflicts and one candidate per option', () => {
  const base = programme('arch');
  const a = choices(base, {signal: {pan: -60}});
  const b = choices(base, {signal: {level: 90}});
  const c = choices(base, {texture: {level: 80}});
  const review = mergeReview('arch', 0, base, [
    proposal('p1', '甲', 0, base, a),
    proposal('p2', '乙', 0, base, b),
    proposal('p3', '丙', 0, base, c),
  ]);
  assert.deepEqual(review.conflicts, ['signal']);
  const conflictRow = review.diffs.find(diff => diff.role === 'signal');
  assert.equal(conflictRow.conflict, true);
  assert.deepEqual(conflictRow.edits.map(edit => edit.proposalId), ['p1', 'p2']);
  assert.equal(review.candidates.length, 2);
  const memberships = review.candidates.map(candidate => candidate.includedProposalIds.slice().sort());
  assert.deepEqual(memberships, [['p1', 'p3'], ['p2', 'p3']]);
  const picked = new Set(review.candidates.map(candidate =>
    candidate.conflicts[0].picked.id + ':' + candidate.conflicts[0].picked.level + ':' +
    candidate.conflicts[0].picked.pan));
  assert.equal(picked.size, 2);
  for (const candidate of review.candidates) {
    const texture = candidate.plan.tracks.find(track => track.role === 'texture');
    assert.equal(texture.level, 80);
  }
});

test('track edits only report the roles a proposal actually changed', () => {
  const base = programme('arch');
  const same = choices(base, {});
  assert.deepEqual(trackEdits(base, same), []);
  const moved = choices(base, {signal: {delay: 120}});
  const edits = trackEdits(base, moved);
  assert.equal(edits.length, 1);
  assert.equal(edits[0].role, 'signal');
  assert.equal(edits[0].to.delay, 120);
});

test('the desk keeps each proposal, its own audition, and only signs the merged plan', t => {
  const desk = local(t);
  const base = desk.desk('arch');
  const left = base.plan.tracks.map(track => track.role === 'signal'
    ? {id: track.id, level: track.level, pan: -60, delay: track.delay}
    : brief(track));
  const louder = base.plan.tracks.map(track => track.role === 'texture'
    ? {id: track.id, level: 72, pan: track.pan, delay: track.delay}
    : brief(track));
  desk.perform('arch', 'propose', 'merge-propose-a', {revision: 0, author: '甲', tracks: left});
  desk.perform('arch', 'propose', 'merge-propose-b', {revision: 0, author: '乙', tracks: louder});
  // 与基线相同的提案被拒绝
  assert.throws(() => desk.perform('arch', 'propose', 'merge-propose-c',
    {revision: 0, author: '重复', tracks: base.plan.tracks.map(brief)}), {code: 'same_mix'});
  const listed = desk.proposals('arch');
  assert.deepEqual(listed.map(item => item.id), ['p1', 'p2']);
  assert.ok(listed.every(item => item.rehearsal === null));
  // 各自提案可独立试听并保留
  const planA = programme('arch', left);
  desk.perform('arch', 'proposalHear', 'merge-hear-a', {revision: 0, proposalId: 1, ...measured(planA)});
  const afterHear = desk.proposals('arch');
  assert.equal(afterHear[0].rehearsal.fingerprint, planA.fingerprint);
  assert.equal(afterHear[1].rehearsal, null);
  // 工作版本身仍未被提案改动
  assert.equal(desk.desk('arch').revision, 0);
  assert.equal(desk.desk('arch').rehearsal, null);
  // 合成出唯一候选并采用
  const review = desk.review('arch');
  assert.equal(review.groups[0].actionable, true);
  const candidate = review.groups[0].review.candidates[0];
  const adopted = desk.perform('arch', 'adopt', 'merge-adopt-01',
    {revision: 0, fingerprint: candidate.fingerprint});
  assert.equal(adopted.revision, 1);
  assert.deepEqual(adopted.provenance.proposalIds, ['p1', 'p2']);
  // 采用后旧组不再可办理，迟到旧窗口的提案与采用都被拒
  assert.equal(desk.review('arch').groups[0].actionable, false);
  assert.throws(() => desk.perform('arch', 'propose', 'merge-late-prop',
    {revision: 0, author: '迟到', tracks: left}), {code: 'stale_draft'});
  assert.throws(() => desk.perform('arch', 'adopt', 'merge-late-adopt',
    {revision: 0, fingerprint: candidate.fingerprint}), {code: 'stale_draft'});
  // 单份提案的旧试听不能作为合成后工作版的确认
  assert.throws(() => desk.perform('arch', 'hear', 'merge-old-hearing',
    {revision: 1, ...measured(planA)}), {code: 'old_mix'});
  const work = desk.desk('arch');
  assert.equal(work.plan.fingerprint, candidate.fingerprint);
  assert.equal(work.rehearsal, null);
  desk.perform('arch', 'hear', 'merge-new-hearing', {revision: 1, ...measured(work.plan)});
  const issued = desk.perform('arch', 'issue', 'merge-issue-001',
    {revision: 1, name: '晚场合成展次'});
  const entry = desk.show(issued.exhibition.key);
  assert.equal(entry.heardFingerprint, candidate.fingerprint);
  assert.deepEqual(entry.provenance.proposalIds, ['p1', 'p2']);
  assert.deepEqual(entry.provenance.sources.map(source => source.proposalId), ['p1', 'p2']);
  const outline = desk.history('arch')[0];
  assert.deepEqual(outline.proposalIds, ['p1', 'p2']);
  assert.equal(outline.fingerprint, candidate.fingerprint);
});

test('a merged candidate can be too loud and keeps issuance blocked until re-audited safely', t => {
  const desk = local(t);
  const base = desk.desk('arch');
  const loud = [
    {id: 'chime', level: 100, pan: -100, delay: 0},
    {id: 'wings', level: 100, pan: -100, delay: 0},
  ];
  desk.perform('arch', 'propose', 'loud-propose-1', {revision: 0, author: '丁', tracks: loud});
  const candidate = desk.review('arch').groups[0].review.candidates[0];
  assert.equal(candidate.plan.signal.safe, false);
  desk.perform('arch', 'adopt', 'loud-adopt-001', {revision: 0, fingerprint: candidate.fingerprint});
  const work = desk.desk('arch');
  desk.perform('arch', 'hear', 'loud-hear-001', {revision: 1, ...measured(work.plan)});
  assert.throws(() => desk.perform('arch', 'issue', 'loud-issue-01',
    {revision: 1, name: '过响展次'}), {code: 'too_loud'});
  assert.deepEqual(desk.history('arch'), []);
});

test('proposal auditions carry their own timestamp independent of working version', t => {
  const desk = local(t);
  const base = desk.desk('arch');
  const moved = base.plan.tracks.map((track, index) => index === 0
    ? {id: track.id, level: track.level, pan: -55, delay: track.delay}
    : brief(track));
  desk.perform('arch', 'propose', 'clock-propose-1', {revision: 0, author: '戊', tracks: moved});
  const plan = programme('arch', moved);
  const heard = desk.perform('arch', 'proposalHear', 'clock-hear-001',
    {revision: 0, proposalId: 1, ...measured(plan)});
  assert.match(heard.proposal.rehearsal.at, /^2026-12-11T08:0/u);
  assert.equal(desk.proposals('arch')[0].rehearsal.at, heard.proposal.rehearsal.at);
});
