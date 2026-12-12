import {action, block, h3, mixSummary, node, paragraph} from './nodes.js';

const roleName = {signal: '提示音', texture: '背景声'};

function values(track) {
  const side = track.pan > 0 ? '右 ' + track.pan : track.pan < 0 ? '左 ' + Math.abs(track.pan) : '居中';
  return '音量 ' + track.level + '% · 声像 ' + side + ' · 延后 ' + track.delay + 'ms · ' + track.id;
}

function diffCard(group) {
  const review = group.review;
  const rows = review.diffs.map(diff => node('li', {'data-diff-role': diff.role,
    'data-conflict': String(diff.conflict)},
    paragraph((roleName[diff.role] ?? diff.role) + (diff.conflict ? ' · 需要取舍' : ' · 可自动合成')),
    paragraph('基线 · ' + values(diff.base), {class: 'desc'}),
    node('ul', {class: 'history'}, ...diff.edits.map(edit => node('li', {},
      paragraph(edit.proposalId + '（' + edit.author + '）' + (diff.conflict ? ' · 冲突改法' : ''),
        {'data-edit': edit.proposalId}),
      paragraph(values(edit.to), {class: 'desc'}))))));
  return block({class: 'card', 'data-diffs': true},
    h3('合成差异' + (review.conflicts.length ? ' · 同声轨存在冲突' : ' · 改动落在不同声轨')),
    paragraph('基线工作版 ' + group.baseRevision + ' · ' + review.baseFingerprint.slice(0, 12), {class: 'desc'}),
    node('ul', {class: 'history'}, ...rows));
}

function sourceLine(source) {
  return (roleName[source.role] ?? source.role) + ' 取自 ' + (source.proposalId ?? '基线') +
    (source.author ? '（' + source.author + '）' : '') + ' · ' + source.id;
}

export async function mergeDesk(host, detail, events) {
  // 试听面板的宿主节点在重渲染之间保持稳定，避免闭包写入已脱离文档的旧节点。
  const audio = {controller: null, abort() { this.controller?.abort(); this.controller = null; }};
  const stages = new Map();
  const saveCard = block({class: 'card', 'data-save-proposal': true});
  const view = block({});

  function stageFor(key) {
    if (!stages.has(key)) stages.set(key, block({}));
    return stages.get(key);
  }

  async function openAudition(key, plan, onConfirm) {
    audio.abort();
    const controller = new AbortController();
    audio.controller = controller;
    const signal = AbortSignal.any([events.signal, controller.signal]);
    const stage = stageFor(key);
    stage.textContent = '正在开启试听…';
    try {
      const {transport} = await import('./transport.js');
      if (signal.aborted) return;
      const lock = transport(stage, plan, events.sources, {signal, confirm: onConfirm});
      lock(false);
    } catch (error) {
      if (!signal.aborted) stage.textContent = error.message;
    }
  }

  function candidateCard(candidate, group) {
    const key = 'candidate:' + candidate.fingerprint;
    const conflicts = candidate.conflicts.length
      ? paragraph('取舍 · ' + candidate.conflicts.map(item =>
          (item.label ?? item.role) + ' 用 ' + values(item.picked)).join('；'),
        {'data-candidate-conflicts': true})
      : paragraph('该候选由不同声轨的提案自动合成。', {class: 'desc'});
    const adopt = action('采用此候选并开启完整试听', () => events.adopt(candidate.fingerprint),
      {'data-adopt': candidate.fingerprint.slice(0, 12)});
    adopt.disabled = !group.actionable;
    const hear = action('先听这版候选（仅下载本候选音源）',
      // 候选试听只作参考，不产生服务器试听记录；采用后仍须完整试听工作版。
      () => openAudition(key, candidate.plan),
      {class: 'alt', 'data-candidate-listen': candidate.fingerprint.slice(0, 12)});
    return block({class: 'card', 'data-candidate': candidate.fingerprint.slice(0, 12)},
      h3('候选方案 ' + candidate.fingerprint.slice(0, 12)),
      mixSummary(candidate.plan),
      paragraph('来源提案 ' + candidate.includedProposalIds.join('、'), {'data-candidate-proposals': true}),
      node('ul', {class: 'history'}, ...candidate.sources.map(source => node('li', {}, sourceLine(source)))),
      conflicts,
      group.actionable ? paragraph('') : paragraph('基线工作版已变化，此组候选仅供查看，不能再采用。', {class: 'desc'}),
      block({class: 'controls'}, hear, adopt), stageFor(key));
  }

  function proposalCard(proposal) {
    const key = 'proposal:' + proposal.id;
    const heard = paragraph(proposal.rehearsal ? '该提案已有各自的完整试听。' : '该提案尚未试听。',
      {'data-proposal-heard': proposal.id});
    const listen = action('试听此提案',
      () => openAudition(key, proposal.plan,
        result => events.proposalHear(Number(proposal.id.slice(1)), result)),
      {class: 'alt', 'data-proposal-listen': proposal.id});
    return block({class: 'card', 'data-proposal': proposal.id},
      h3(proposal.id + ' · ' + proposal.author),
      paragraph('基线工作版 ' + proposal.baseRevision, {class: 'desc'}),
      node('ul', {class: 'history'}, ...proposal.tracks.map(track => node('li', {}, values(track)))),
      heard, block({class: 'controls'}, listen), stageFor(key));
  }

  async function render() {
    const data = await events.load();
    saveCard.replaceChildren(h3('保存当前调音为提案'),
      node('label', {}, '提案人', node('input', {name: 'author', maxlength: 40, required: true,
        'data-author': true, placeholder: '例如 甲'})),
      action('存为提案', async () => {
        const author = saveCard.querySelector('[data-author]').value;
        await events.propose(author, events.getTracks());
        await render();
      }, {'data-propose': true}));
    if (!data.groups.length) {
      view.replaceChildren(paragraph('还没有提案。两位展员可先在调音台各自调整，再存为提案。', {'data-empty': true}));
      return;
    }
    view.replaceChildren(...data.groups.map(group => block({class: 'workspace',
      'data-group': group.baseRevision, 'data-actionable': String(group.actionable)},
      diffCard(group),
      block({}, h3('可办理的候选方案'), ...group.review.candidates.map(candidate => candidateCard(candidate, group))),
      block({}, h3('各人提案与各自试听'), ...group.review.proposalIds.map(pid => {
        const proposal = data.proposals.find(item => item.id === pid && item.baseRevision === group.baseRevision);
        return proposal ? proposalCard(proposal) : paragraph('缺少提案 ' + pid);
      })))));
  }

  host.replaceChildren(h3('提案合成与差异'),
    paragraph('未选择试听方案前不会下载任何 WAV；选中后仅拉取该方案实际使用的音源。', {class: 'desc'}),
    saveCard, view);
  await render();
  return render;
}
