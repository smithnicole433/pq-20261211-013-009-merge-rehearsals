import assert from 'node:assert/strict';

// 始终使用完整属性名匹配，避免 data-candidate 连带命中 data-candidate-conflicts 等
const exact = (page, attribute, value) =>
  page.locator(value === undefined ? '[data-' + attribute + ']' : '[data-' + attribute + '="' + value + '"]');

async function flag(page) {
  await page.waitForFunction(() => document.getElementById('status').textContent.includes('办理已确认')
    || document.getElementById('status').textContent.includes('已找回原操作回执'));
}

async function operation(page, button, name) {
  const received = page.waitForResponse(response => response.url().endsWith('/' + name));
  await button.click();
  const reply = await received;
  assert.equal(reply.status(), 201, await reply.text());
  await flag(page);
  return reply.json();
}

async function controls(page, role, patch) {
  const section = exact(page, 'role', role);
  for (const [name, value] of Object.entries(patch)) {
    const item = section.locator('[name="' + name + '"]');
    if (name === 'source') await item.selectOption(value);
    else await item.fill(String(value));
  }
}

async function saveProposal(page, author) {
  await exact(page, 'author').fill(author);
  return operation(page, exact(page, 'propose'), 'propose');
}

export async function mergeRehearsal(page, origin, monitor) {
  await page.goto(origin, {waitUntil: 'load'});
  await exact(page, 'scene', 'arch').waitFor({state: 'visible'});
  monitor.boundary('merge-open');
  await exact(page, 'scene', 'arch').click();
  await exact(page, 'desk', 'arch').waitFor();
  await exact(page, 'merge').click();
  await exact(page, 'empty').waitFor();
  const emptyRows = monitor.rows().filter(row => row.phase === 'merge-open');
  assert.equal(emptyRows.filter(row => row.category === 'audio').length, 0);

  monitor.boundary('merge-proposals');
  // 展员甲：提示音移到左边
  await controls(page, 'signal', {pan: -60});
  const p1 = await saveProposal(page, '甲');
  await exact(page, 'proposal', 'p1').waitFor();
  // 展员乙：背景声调大（不同声轨，可自动合成）
  await controls(page, 'signal', {pan: -20});
  await controls(page, 'texture', {level: 72});
  const p2 = await saveProposal(page, '乙');
  await exact(page, 'proposal', 'p2').waitFor();
  // 展员丙：也改提示音电平（同声轨冲突，需要取舍）
  await controls(page, 'texture', {level: 48});
  await controls(page, 'signal', {level: 80});
  const p3 = await saveProposal(page, '丙');
  await exact(page, 'proposal', 'p3').waitFor();
  assert.deepEqual([p1.proposal.id, p2.proposal.id, p3.proposal.id], ['p1', 'p2', 'p3']);

  monitor.boundary('merge-review');
  // 打开合成差异到看到可办理候选：此阶段仍不下载任何 WAV
  const conflict = exact(page, 'conflict', 'true');
  await conflict.waitFor();
  assert.equal(await conflict.count(), 1);
  await exact(page, 'candidate', undefined).first().waitFor();
  const candidates = page.locator('[data-candidate]');
  assert.equal(await candidates.count(), 2);
  const reviewRows = monitor.rows().filter(row => row.phase === 'merge-review');
  assert.equal(reviewRows.filter(row => row.category === 'audio').length, 0);
  const diffRoles = await exact(page, 'diff-role').allInnerTexts();
  assert.ok(diffRoles.some(text => text.includes('提示音') && text.includes('需要取舍')));
  assert.ok(diffRoles.some(text => text.includes('背景声') && text.includes('可自动合成')));

  monitor.boundary('merge-listen');
  // 选中一个候选试听：仅拉取该候选实际使用的两份音源
  const candidateCard = page.locator('[data-candidate]').first();
  await candidateCard.locator('[data-candidate-listen]').click();
  await candidateCard.locator('[data-listen]').waitFor();
  await candidateCard.locator('[data-listen]').click();
  await candidateCard.locator('[data-measured]').waitFor();
  const listenRows = monitor.rows().filter(row => row.phase === 'merge-listen' && row.category === 'audio');
  assert.deepEqual(listenRows.map(row => row.path).sort(),
    ['/api/audio/chime/1.wav', '/api/audio/wings/1.wav']);
  assert.equal(listenRows.every(row => row.status === 200 && !row.error), true);

  monitor.boundary('merge-adopt');
  const target = page.locator('[data-candidate]').first();
  const shortId = (await target.getAttribute('data-candidate'));
  await exact(page, 'adopt', shortId).click();
  const adopted = await page.waitForResponse(response => response.url().endsWith('/adopt'));
  assert.equal(adopted.status(), 201);
  await flag(page);
  // 采用后接班人的完整试听面板才开启，且工作版换成合成计划
  await exact(page, 'audition').waitFor();
  const revision = await exact(page, 'revision').innerText();
  assert.match(revision, /^工作版 1/u);

  monitor.boundary('merge-full-audio');
  const listening = page.locator('#desk > .card:not([hidden])').filter({has: page.locator('[data-transport]')});
  await listening.locator('[data-listen]').click();
  await listening.locator('[data-measured]').waitFor();
  const proof = await operation(page, listening.locator('[data-confirm]'), 'hear');
  assert.equal(proof.rehearsal.full, true);

  monitor.boundary('merge-issue');
  await exact(page, 'gallery').click();
  await exact(page, 'issue').waitFor();
  assert.equal(await exact(page, 'issue').isDisabled(), false);
  await page.locator('input[name="exhibit"]').fill('门楼晚场合成');
  await exact(page, 'issue').click();
  const issueReply = await page.waitForResponse(response => response.url().endsWith('/issue'));
  assert.equal(issueReply.status(), 201);
  await flag(page);
  const issued = await issueReply.json();
  const entry = await page.request.get(origin + '/api/exhibitions/' + issued.exhibition.key)
    .then(reply => reply.json());
  assert.equal(entry.heardFingerprint, entry.plan.fingerprint);
  assert.deepEqual(entry.provenance.proposalIds, ['p1', 'p2']);
  assert.deepEqual(entry.provenance.sources.map(source => [source.role, source.proposalId]),
    [['signal', 'p1'], ['texture', 'p2']]);

  monitor.boundary('merge-archive');
  await exact(page, 'archived', issued.exhibition.key).click();
  const archive = page.locator('#desk [data-audience]');
  await exact(archive, 'exhibition', issued.exhibition.key).waitFor();
  await exact(archive, 'slip').click();
  await exact(archive, 'lineage').waitFor();
  const lineage = await exact(archive, 'lineage').innerText();
  assert.ok(lineage.includes('p1') && lineage.includes('p2'));
  await exact(archive, 'heard-version').waitFor();

  return {
    shortId,
    issued: {
      key: entry.key, revision: entry.revision, fingerprint: entry.plan.fingerprint,
      proposalIds: entry.provenance.proposalIds,
      sources: entry.provenance.sources.map(source => source.proposalId),
      heardFingerprint: entry.heardFingerprint,
    },
    conflictRoles: diffRoles,
    candidateCount: await candidates.count(),
    rows: monitor.rows(),
  };
}
