function number(value) {
  return value.toFixed(4);
}

function point(frame, rate) {
  return (frame / rate).toFixed(3) + ' 秒';
}

function pairs(values) {
  return '左 ' + number(values[0]) + '，右 ' + number(values[1]);
}

function describe(track, rate) {
  const voice = track.role === 'signal' ? '提示音' : '背景声';
  const side = track.pan === 0 ? '居中' : (track.pan < 0 ? '向左 ' : '向右 ') + Math.abs(track.pan);
  const marks = track.cues.map(mark => '    ' + mark.label + ' · ' + point(track.startFrame + mark.frame, rate));
  return [
    voice + ' · ' + track.label + ' · ' + track.id + ' v' + track.generation,
    '  电平 ' + track.level + '% · ' + side,
    '  时段 ' + point(track.startFrame, rate) + ' 至 ' + point(track.startFrame + track.frames, rate),
    '  音源摘要 ' + track.digest,
    ...marks,
  ];
}

function lineage(entry) {
  const lines = ['实际试听版本 ' + entry.heardFingerprint];
  const provenance = entry.provenance;
  if (!provenance) {
    lines.push('本展次由工作版直接调音，未经提案合成');
    return lines;
  }
  lines.push('合成基线工作版 ' + provenance.baseRevision + ' · ' + provenance.baseFingerprint);
  lines.push('采用提案 ' + provenance.proposalIds.join('、'));
  for (const source of provenance.sources) {
    const voice = source.role === 'signal' ? '提示音' : '背景声';
    lines.push('  ' + voice + ' 取自 ' + (source.proposalId ?? '基线') +
      (source.author ? '（' + source.author + '）' : '') + ' · 声纹 ' + source.id);
  }
  return lines;
}

export function dispatchSlip(entry) {
  const {plan, rehearsal} = entry;
  return [
    entry.name,
    '展次 ' + entry.key + ' · 工作版 ' + entry.revision,
    '签发 ' + entry.at,
    '试听确认 ' + rehearsal.at,
    '出场时长 ' + point(plan.frames, plan.sampleRate),
    '声压峰值上限 ' + number(plan.signal.ceiling),
    '计划峰值 ' + pairs(plan.signal.peaks),
    '试听峰值 ' + pairs(rehearsal.peaks),
    '计划摘要 ' + plan.fingerprint,
    ...lineage(entry),
    '',
    ...plan.tracks.flatMap(track => describe(track, plan.sampleRate)),
    '',
  ].join('\n');
}
