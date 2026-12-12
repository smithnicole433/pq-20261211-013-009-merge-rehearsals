import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createHash} from 'node:crypto';
import {readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {bundle} from '../tools/build.js';
import {kind, phases, stability, waterfall} from '../tools/trace.js';
import {measured, receiving, safe, loud, scratch} from './harness.js';

test('a cold layout can list available exhibits and the editor loads mix but no media bodies', async t => {
  const folder = await scratch(t);
  await writeFile(join(folder, 'index.html'), await readFile('console/index.html', 'utf8'));
  const {get} = await receiving(t, folder);
  const home = await get('/');
  assert.equal(home.status, 200);
  assert.match(home.headers.get('content-security-policy'), /default-src 'self'/u);
  const document = await home.text();
  assert.match(document, /声景试播台/u);
  assert.doesNotMatch(document, /\/api\/audio\//u);
  const route = await get('/api/scenes');
  assert.equal(route.headers.get('cache-control'), 'no-store');
  const scenes = await route.json();
  assert.deepEqual(scenes.map(scene => [scene.id, scene.latest]), [['arch', null], ['turn', null]]);
  assert.ok(scenes.every(item => !Object.hasOwn(item, 'plan')));
  const detail = await get('/api/desk/arch').then(reply => reply.json());
  assert.equal(detail.sources.length, 3);
  assert.equal(detail.revision, 0);
  assert.equal(detail.plan.tracks.length, 2);
  assert.ok(detail.plan.tracks.every(track => track.digest.length === 64 && !Object.hasOwn(track, 'pcm')));
});

test('wave and waveform are separate resources with generation and bounded browser payload', async t => {
  const {get} = await receiving(t, 'unused');
  const media = await get('/api/audio/chime/1.wav');
  assert.equal(media.status, 200);
  assert.equal(media.headers.get('content-type'), 'audio/wav');
  assert.match(media.headers.get('cache-control'), /immutable/u);
  const pcm = Buffer.from(await media.arrayBuffer());
  assert.equal(Number(media.headers.get('content-length')), pcm.length);
  const digest = createHash('sha256').update(pcm).digest('hex');
  const cached = await get('/api/audio/chime/1.wav', {'if-none-match': '"' + digest + '"'});
  assert.equal(cached.status, 304);
  assert.equal((await cached.arrayBuffer()).byteLength, 0);
  const wrong = await get('/api/audio/chime/99.wav', {'if-none-match': '"' + digest + '"'});
  assert.equal(wrong.status, 404);
  assert.equal((await wrong.json()).code, 'unknown_audio');
  const preview = await get('/api/outline/chime/64');
  assert.equal(preview.status, 200);
  const data = await preview.json();
  assert.equal(data.bins.length, 64);
  assert.equal(data.generation, 1);
  assert.equal(data.id, 'chime');
  assert.ok(JSON.stringify(data).length < pcm.length / 20);
  for (const level of [11, 161, 999999999999999999]) {
    const result = await get('/api/outline/chime/' + level);
    assert.equal(result.status, 422);
    assert.equal((await result.json()).code, 'bad_bins');
  }
});

test('concurrent saves through the HTTP contract select one version, then accept a valid correction', async t => {
  const {get, send} = await receiving(t, 'unused');
  const requests = [
    send('arch', 'save', {revision: 0, tracks: safe}, 'concurrent-a'),
    send('arch', 'save', {revision: 0, tracks: loud}, 'concurrent-b'),
  ];
  const results = await Promise.all(requests);
  assert.deepEqual(results.map(item => item.status).sort(), [201, 409]);
  const winner = results.findIndex(item => item.status === 201);
  const loser = 1 - winner;
  assert.equal(results[loser].result.code, 'stale_draft');
  const version = await get('/api/desk/arch').then(reply => reply.json());
  assert.equal(version.revision, 1);
  assert.equal(version.plan.signal.safe, winner === 0);
  const requestsByIndex = [{key: 'concurrent-a', tracks: safe}, {key: 'concurrent-b', tracks: loud}];
  const second = requestsByIndex[loser];
  const next = await send('arch', 'save', {revision: 1, tracks: second.tracks}, second.key);
  assert.equal(next.status, 201);
  assert.equal(next.result.revision, 2);
  const first = requestsByIndex[winner];
  const repeat = await send('arch', 'save', {revision: 0, tracks: first.tracks}, first.key);
  assert.deepEqual(repeat, {status: 200, result: {...results[winner].result, reused: true}});
  assert.equal((await get('/api/desk/arch').then(r => r.json())).revision, 2);
});

test('signed history, a deterministic text receipt and late mismatches traverse the same scope', async t => {
  const {get, send} = await receiving(t, 'unused');
  const work = await get('/api/desk/arch').then(reply => reply.json());
  assert.equal((await get('/api/exhibitions/arch-1.txt')).status, 404);
  const before = await send('arch', 'issue', {revision: 0, name: '试播'});
  assert.equal(before.status, 409);
  assert.equal(before.result.code, 'needs_audition');
  const ready = await send('arch', 'hear', {revision: 0, ...measured(work.plan)});
  assert.equal(ready.status, 201);
  const issued = await send('arch', 'issue', {revision: 0, name: '通过的场次'}, 'signed-slot');
  assert.equal(issued.result.exhibition.revision, 0);
  const outline = await get('/api/desk/arch/past').then(reply => reply.json());
  assert.equal(outline.length, 1);
  assert.equal(outline[0].name, '通过的场次');
  const [json, text] = await Promise.all([get('/api/exhibitions/arch-1'), get('/api/exhibitions/arch-1.txt')]);
  const details = await json.json();
  const saved = await text.text();
  assert.equal(details.rehearsal.fingerprint, work.plan.fingerprint);
  assert.equal(text.headers.get('cache-control'), 'no-store');
  assert.equal(text.headers.get('content-disposition'), 'attachment; filename="arch-1.txt"');
  assert.match(saved, /背景声 · 鸽铃声纹/u);
  assert.equal((await send('arch', 'save', {revision: 0, tracks: safe})).status, 201);
  const rejected = await send('arch', 'hear', {revision: 1, ...measured(work.plan)});
  assert.equal(rejected.result.code, 'old_mix');
  assert.equal(await get('/api/exhibitions/arch-1.txt').then(reply => reply.text()), saved);
  const retry = await send('arch', 'issue', {name: '通过的场次', revision: 0}, 'signed-slot');
  assert.equal(retry.status, 200);
  assert.equal(retry.result.exhibition.key, details.key);
});

test('rejected payloads return explicit client errors with no revision change', async t => {
  const {url, get, send} = await receiving(t, 'unused');
  const endpoint = url + '/api/desk/arch/save';
  for (const [type, body, status, code] of [
    ['text/plain', '{"revision":0}', 415, 'media_type'],
    ['application/json', '{', 400, 'bad_json'],
    ['application/json', '[]', 400, 'bad_json'],
    ['application/json', JSON.stringify({note: '大'.repeat(4000)}), 413, 'too_large'],
  ]) {
    const response = await fetch(endpoint, {method: 'POST', headers: {'content-type': type, 'x-operation': 'same-probe-id'}, body});
    assert.equal(response.status, status);
    assert.equal((await response.json()).code, code);
  }
  assert.equal((await get('/api/desk/arch').then(reply => reply.json())).revision, 0);
  assert.equal((await send('arch', 'save', {revision: 0, tracks: safe}, 'same-probe-id')).status, 201);
  const unknown = await fetch(url + '/api/desk/arch', {method: 'DELETE'});
  assert.equal(unknown.status, 405);
});

test('real built assets separate the console, renderer and release view', async t => {
  const target = await scratch(t);
  const manifest = await bundle(target);
  assert.deepEqual(manifest.single.map(entry => entry.url), ['main.js']);
  const first = manifest.split.find(entry => entry.url === 'main.js');
  const whole = manifest.single[0];
  assert.ok(first.bytes < whole.bytes * .62);
  const {get} = await receiving(t, join(target, 'split'));
  for (const feature of ['desk', 'audio', 'release', 'graph']) {
    const module = 'console/' + feature + '.js';
    assert.ok(whole.sources.includes(module));
    assert.ok(!first.sources.includes(module));
    const chunk = manifest.split.find(entry => entry.sources.includes(module));
    assert.match(chunk.url, /^chunks\//u);
    const served = await get('/' + chunk.url);
    assert.equal(served.status, 200);
    assert.match(served.headers.get('cache-control'), /max-age=31536000, immutable/u);
    assert.equal(createHash('sha256').update(Buffer.from(await served.arrayBuffer())).digest('hex'), chunk.sha256);
  }
  const parsed = JSON.parse(await readFile(join(target, 'manifest.json'), 'utf8'));
  assert.deepEqual(parsed, manifest);
});

test('proposal review exposes conflicts and candidates, and adoption opens a fresh working revision', async t => {
  const {get, send} = await receiving(t, 'unused');
  const work = await get('/api/desk/arch').then(reply => reply.json());
  const left = work.plan.tracks.map(track => track.role === 'signal'
    ? {id: track.id, level: track.level, pan: -60, delay: track.delay}
    : {id: track.id, level: track.level, pan: track.pan, delay: track.delay});
  const louder = work.plan.tracks.map(track => track.role === 'texture'
    ? {id: track.id, level: 72, pan: track.pan, delay: track.delay}
    : {id: track.id, level: track.level, pan: track.pan, delay: track.delay});
  const clash = work.plan.tracks.map(track => track.role === 'signal'
    ? {id: track.id, level: 90, pan: track.pan, delay: track.delay}
    : {id: track.id, level: track.level, pan: track.pan, delay: track.delay});
  const first = await send('arch', 'propose', {revision: 0, author: '甲', tracks: left}, 'web-propose-01');
  assert.equal(first.status, 201);
  assert.equal(first.result.proposal.id, 'p1');
  await send('arch', 'propose', {revision: 0, author: '乙', tracks: louder}, 'web-propose-02');
  await send('arch', 'propose', {revision: 0, author: '丙', tracks: clash}, 'web-propose-03');
  const review = await get('/api/proposals/arch/review').then(reply => reply.json());
  assert.equal(review.revision, 0);
  assert.equal(review.groups.length, 1);
  assert.equal(review.groups[0].actionable, true);
  assert.deepEqual(review.groups[0].review.conflicts, ['signal']);
  assert.equal(review.groups[0].review.candidates.length, 2);
  assert.ok(review.groups[0].review.candidates.every(candidate => candidate.plan.tracks.length === 2));
  const proposals = await get('/api/proposals/arch').then(reply => reply.json());
  assert.deepEqual(proposals.map(item => item.id), ['p1', 'p2', 'p3']);
  assert.ok(proposals.every(item => item.plan && item.rehearsal === null));
  // 各提案试听独立保留
  const heard = await send('arch', 'proposalHear', {
    revision: 0, proposalId: 1, fingerprint: proposals[0].fingerprint, full: true,
    digests: proposals[0].plan.tracks.map(track => track.digest),
    frames: proposals[0].plan.frames, peaks: proposals[0].plan.signal.peaks,
  }, 'web-phear-0001');
  assert.equal(heard.status, 201);
  assert.equal((await get('/api/proposals/arch').then(r => r.json()))[0].rehearsal.full, true);
  // 采用一个候选，旧组随即不可办理
  const target = review.groups[0].review.candidates[0];
  const adopted = await send('arch', 'adopt', {revision: 0, fingerprint: target.fingerprint}, 'web-adopt-001');
  assert.equal(adopted.status, 201);
  assert.equal(adopted.result.revision, 1);
  assert.deepEqual(adopted.result.provenance.proposalIds, target.includedProposalIds);
  const after = await get('/api/proposals/arch/review').then(reply => reply.json());
  assert.equal(after.groups[0].actionable, false);
  // 迟到的旧窗口不能改变审阅中的方案，也不能再采用旧候选
  const late = await send('arch', 'propose', {revision: 0, author: '迟到', tracks: left}, 'web-propose-late');
  assert.equal(late.status, 409);
  assert.equal(late.result.code, 'stale_draft');
  const staleAdopt = await send('arch', 'adopt', {revision: 0, fingerprint: target.fingerprint}, 'web-adopt-late');
  assert.equal(staleAdopt.status, 409);
  const unknown = await send('arch', 'adopt', {revision: 1, fingerprint: target.fingerprint}, 'web-adopt-gone');
  assert.equal(unknown.result.code, 'no_proposals');
  // 操作编号幂等
  const replay = await send('arch', 'adopt', {revision: 0, fingerprint: target.fingerprint}, 'web-adopt-001');
  assert.equal(replay.status, 200);
  assert.equal(replay.result.reused, true);
});

test('the split build keeps the proposal console in its own lazy chunk under the wire budget', async t => {
  const target = await scratch(t);
  const manifest = await bundle(target);
  const chunk = manifest.split.find(entry => entry.sources.includes('console/proposals.js'));
  assert.ok(chunk.url.startsWith('chunks/'));
  assert.ok(chunk.bytes <= 14000, '提案块实传 ' + chunk.bytes + ' 字节，超出 14000 预算');
  assert.ok(!manifest.single[0].url.includes('chunks'));
});

test('trace reports segment boundaries and stable layout independently', () => {
  const rows = [
    {started: 2, phase: 'entry', wire: 0, path: '/main.js', category: 'script', status: 200},
    {started: 2.08, phase: 'waveform', wire: 1100, path: '/api/outline/chime/48', category: 'waveform', status: 200},
    {started: 2.15, phase: 'play', wire: 80, path: '/api/audio/chime/99.wav', category: 'audio', status: 404},
    {started: 2.17, phase: 'play', wire: 0, path: '/api/audio/wings/1.wav', category: 'audio', error: 'cancelled'},
  ];
  assert.deepEqual(rows.map(item => kind(item.path)), ['script', 'waveform', 'audio', 'audio']);
  const sizes = phases(rows);
  assert.deepEqual(sizes.entry.script, {count: 1, wire: 0, failed: 0});
  assert.deepEqual(sizes.play.audio, {count: 2, wire: 80, failed: 2});
  assert.equal(sizes.waveform.waveform.wire, 1100);
  assert.deepEqual(waterfall(rows).map(item => item.atMs), [0, 80, 150, 170]);
  assert.equal(stability([]), 0);
  const samples = [{at: 0, value: .01}, {at: 220, value: .02}, {at: 2500, value: .027}, {at: 2990, value: .02}];
  assert.ok(Math.abs(stability(samples) - .047) < .000001);
  assert.ok(Math.abs(stability([{at: 0, value: .03}, {at: 1000, value: .04}]) - .04) < .000001);
});
