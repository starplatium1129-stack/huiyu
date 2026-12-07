import fs from 'fs';
import path from 'path';
import * as catalogSnapshot from '../lib/catalog-snapshot.ts';

// Report only by default. Pass --check to fail on any finding, including pinned scenes.
interface AuditScene { id: string; title: string; char?: string; prompt?: string }

const root = path.resolve(import.meta.dirname, '..', '..');
const records = catalogSnapshot.read(root);
const scenes: AuditScene[] = records
  ? catalogSnapshot.views(records).scenes
  : JSON.parse(fs.readFileSync(path.join(root, 'data', 'scenes.json'), 'utf8'));
const pinned = records?.find(record => record.kind === 'document' && record.id === 'prompt-pinned-scenes')?.data.scenes;
const findings: { id: string; title: string; issues: string[]; protected: boolean }[] = [];

for (const scene of scenes) {
  const prompt = String(scene.prompt || '');
  const issues: string[] = [];
  const fullBody = /\bfull[\s_-]?body\b/i.test(prompt);
  if (/\bclose[\s_-]?up\b/i.test(prompt) && (fullBody || /\bwide[\s_-]?shot\b/i.test(prompt))) issues.push('镜头同时包含 close_up 与 full_body/wide_shot');
  if (/\bupper[\s_-]?body\b/i.test(prompt) && fullBody) issues.push('镜头同时包含 upper_body 与 full_body');
  if (scene.char === 'triad' && !/\bBREAK\b/i.test(prompt)) issues.push('双人场景缺少 BREAK 分区');
  if (issues.length) findings.push({ id: scene.id, title: scene.title, issues, protected: Boolean(pinned && Object.hasOwn(pinned, scene.id)) });
}

const protectedCount = findings.filter(finding => finding.protected).length;
console.log(`Prompt audit: ${scenes.length} scenes, ${findings.length - protectedCount} actionable findings, ${protectedCount} pinned findings`);
for (const finding of findings) {
  const status = finding.protected ? '（定稿，需实图复核后走 scenes:pin-capture）' : '';
  console.log(`${finding.id} ${finding.title}${status} - ${finding.issues.join('；')}`);
}
if (process.argv.includes('--check') && findings.length) process.exitCode = 1;
