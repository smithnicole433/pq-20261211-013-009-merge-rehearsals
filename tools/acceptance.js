import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {chromium} from 'playwright-core';
import {programmeDesk} from '../programme/desk.js';
import {webDesk} from '../service/http.js';
import {trace, phases, stability, standard, waterfall} from './trace.js';
import {rehearsal} from './rehearse.js';
import {mergeRehearsal} from './merge-rehearse.js';

const manifest = JSON.parse(await readFile('dist/manifest.json', 'utf8'));
const browser = await chromium.launch({args: ['--no-sandbox', '--disable-dev-shm-usage']});

function assertOriginalFlow(preset, result, rows, failures) {
  const groups = phases(rows);
  const current = result.final.display;
  assert.deepEqual(failures, []);
  assert.equal(current.viewport, standard.viewport.width);
  assert.equal(current.content, current.viewport);
  assert.ok(stability(current.layout) <= .1);
  assert.ok(!groups.entry.audio && !groups.setup.audio && !groups.waveform.audio);
  assert.equal(groups.waveform.waveform.count, 1);
  for (const phase of ['unsafe-audio', 'safe-audio', 'archived']) {
    assert.equal(groups[phase].audio.count, 2);
    assert.equal(groups[phase].audio.failed, 0);
  }
  assert.deepEqual(rows.filter(row => row.phase === 'safe-audio' && row.category === 'audio')
    .map(row => row.path).sort(), ['/api/audio/chime/1.wav', '/api/audio/paving/1.wav']);
  assert.deepEqual(rows.filter(row => row.phase === 'review' && row.category === 'audio'), []);
  if (preset === 'split') {
    for (const [module, phase] of [['desk', 'setup'], ['graph', 'waveform'], ['audio', 'unsafe-audio'], ['release', 'review']]) {
      const chunk = manifest.split.find(entry => entry.sources.includes('console/' + module + '.js'));
      assert.ok(chunk?.url.startsWith('chunks/'));
      assert.ok(rows.some(row => row.path === '/' + chunk.url && row.phase === phase), module);
    }
  }
}

async function verify(preset) {
  const desk = programmeDesk(':memory:');
  const running = webDesk(desk, resolve('dist', preset));
  running.listen(0, '127.0.0.1');
  await once(running, 'listening');
  const context = await browser.newContext({viewport: standard.viewport, isMobile: true, hasTouch: true, acceptDownloads: true});
  try {
    const origin = 'http://127.0.0.1:' + running.address().port;
    const page = await context.newPage();
    const failures = [];
    page.on('pageerror', error => failures.push(error.message));
    const monitor = await trace(context, page, origin);
    const result = await rehearsal(page, origin, monitor);
    assertOriginalFlow(preset, result, result.rows, failures);

    // 合成剧本在同一浏览器情境的独立服务与独立账本中执行
    const mergeDesk = programmeDesk(':memory:');
    const mergeRunning = webDesk(mergeDesk, resolve('dist', preset));
    mergeRunning.listen(0, '127.0.0.1');
    await once(mergeRunning, 'listening');
    let merge;
    try {
      const mergeOrigin = 'http://127.0.0.1:' + mergeRunning.address().port;
      const mergePage = await context.newPage();
      const mergeFailures = [];
      mergePage.on('pageerror', error => mergeFailures.push(error.message));
      const mergeMonitor = await trace(context, mergePage, mergeOrigin);
      merge = await mergeRehearsal(mergePage, mergeOrigin, mergeMonitor);
      assert.deepEqual(mergeFailures, []);
      const mergeGroups = phases(merge.rows);
      for (const phase of ['merge-open', 'merge-proposals', 'merge-review']) {
        assert.ok(!mergeGroups[phase]?.audio, phase + ' 不应下载 WAV');
      }
      assert.equal(mergeGroups['merge-listen'].audio.count, 2);
      assert.equal(mergeGroups['merge-listen'].audio.failed, 0);
      assert.equal(mergeGroups['merge-full-audio'].audio.count, 2);
      if (preset === 'split') {
        const chunk = manifest.split.find(entry => entry.sources.includes('console/proposals.js'));
        assert.ok(chunk, '拆包必须把合成台拆成独立懒加载块');
        assert.ok(chunk.bytes <= 14000, '合成台新增 JS 实传 ' + chunk.bytes + ' 字节，超出 14000 预算');
        assert.ok(merge.rows.some(row => row.path === '/' + chunk.url && row.phase === 'merge-open'),
          '合成台块必须在打开合成差异时才加载');
        merge.chunkBytes = chunk.bytes;
        merge.chunkUrl = chunk.url;
      }
    } finally {
      await new Promise((done, reject) => mergeRunning.close(error => error ? reject(error) : done()));
      mergeDesk.close();
    }
    return {
      groups: phases(result.rows), layout: stability(result.final.display.layout),
      initial: result.initial, final: result.final, original: result.original,
      timeline: waterfall(result.rows),
      merge: {
        issued: merge.issued, conflictRoles: merge.conflictRoles, candidateCount: merge.candidateCount,
        shortId: merge.shortId, chunkBytes: merge.chunkBytes ?? null, chunkUrl: merge.chunkUrl ?? null,
        timeline: waterfall(merge.rows),
      },
    };
  } finally {
    await context.close();
    await new Promise((done, reject) => running.close(error => error ? reject(error) : done()));
    desk.close();
  }
}

try {
  const single = await verify('single');
  const split = await verify('split');
  assert.deepEqual(single.original, split.original);
  assert.ok(split.groups.entry.script.wire < single.groups.entry.script.wire * .62);
  // 用相同提案验证两版的冲突显示与签发结果
  assert.equal(single.merge.candidateCount, split.merge.candidateCount);
  assert.deepEqual(single.merge.conflictRoles, split.merge.conflictRoles);
  assert.deepEqual(
    {...single.merge.issued, key: single.merge.issued.key.replace(/-\d+$/u, '')},
    {...split.merge.issued, key: split.merge.issued.key.replace(/-\d+$/u, '')},
  );
  const full = {standard, chromium: browser.version(), single, split};
  if (process.env.SOUND_REPORT) {
    const location = resolve(process.env.SOUND_REPORT);
    await mkdir(location, {recursive: true});
    await writeFile(resolve(location, 'trace.json'), JSON.stringify(full, null, 2) + '\n');
  }
  const summary = ({timeline, ...brief}) => ({...brief, requests: timeline.length});
  console.log(JSON.stringify({...full, single: summary(single), split: summary(split)}, null, 2));
} finally {
  browser.close();
}
