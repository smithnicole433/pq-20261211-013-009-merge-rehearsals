import {selectSource} from '../media/sources.js';
import {programme} from './mix.js';

export const roleLabels = {signal: '提示音', texture: '背景声'};

export function brief(track) {
  return {id: track.id, level: track.level, pan: track.pan, delay: track.delay};
}

function roleOf(id) {
  return selectSource(id)?.role ?? null;
}

// 相对基线计划，逐条声轨列出提案改动；未改的声轨不出现在差异里。
export function trackEdits(basePlan, choices) {
  const current = new Map(basePlan.tracks.map(track => [track.role, track]));
  const edits = [];
  for (const choice of choices) {
    const role = roleOf(choice.id);
    const before = current.get(role);
    const from = before ? brief(before) : null;
    const to = brief(choice);
    if (!before || JSON.stringify(from) !== JSON.stringify(to)) edits.push({role, from, to});
  }
  return edits;
}

function optionKey(option) {
  return JSON.stringify(option.to);
}

// 把同一基线上的多份提案合成可办理的候选方案：
// 不同声轨的改动自动合并；同一声轨出现不同改法即冲突，每个取舍各成一个候选。
export function mergeReview(sceneId, baseRevision, basePlan, proposals) {
  const options = new Map();
  const diffs = [];
  for (const proposal of proposals) {
    for (const edit of trackEdits(basePlan, proposal.tracks)) {
      if (!options.has(edit.role)) options.set(edit.role, new Map());
      const bucket = options.get(edit.role);
      if (!bucket.has(optionKey(edit))) {
        bucket.set(optionKey(edit), {...edit.to, proposalId: proposal.id, author: proposal.author});
      }
      diffs.push({...edit, proposalId: proposal.id, author: proposal.author});
    }
  }
  const roles = [...options.keys()];
  const conflicts = roles.filter(role => options.get(role).size > 1);
  const diffView = roles.map(role => {
    const base = basePlan.tracks.find(track => track.role === role);
    return {
      role, label: roleLabels[role] ?? role,
      base: base ? brief(base) : null,
      conflict: conflicts.includes(role),
      edits: diffs.filter(diff => diff.role === role),
    };
  });
  const candidates = [];
  const walk = (index, picked) => {
    if (index === roles.length) {
      const choiceByRole = new Map(picked.map(option => [roleOf(option.id), option]));
      const choices = basePlan.tracks.map(track => {
        const option = choiceByRole.get(track.role);
        const values = option ? brief(option) : brief(track);
        return values;
      });
      const plan = programme(sceneId, choices);
      const sources = basePlan.tracks.map(track => {
        const option = choiceByRole.get(track.role);
        return option
          ? {role: track.role, id: option.id, proposalId: option.proposalId, author: option.author}
          : {role: track.role, id: track.id, proposalId: null, author: '基线'};
      });
      const includedProposalIds = [...new Set(sources.map(source => source.proposalId).filter(Boolean))];
      candidates.push({
        fingerprint: plan.fingerprint, plan, choices, sources, includedProposalIds,
        conflicts: conflicts.map(role => ({role, label: roleLabels[role] ?? role,
          picked: brief(choiceByRole.get(role))})),
      });
      return;
    }
    for (const option of options.get(roles[index]).values()) walk(index + 1, [...picked, option]);
  };
  walk(0, []);
  return {
    baseRevision,
    baseFingerprint: basePlan.fingerprint,
    proposalIds: proposals.map(proposal => proposal.id),
    diffs: diffView,
    conflicts,
    candidates,
  };
}

export function findCandidate(review, fingerprint) {
  return review.candidates.find(candidate => candidate.fingerprint === fingerprint) ?? null;
}
