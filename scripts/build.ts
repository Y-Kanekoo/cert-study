import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { buildWorker, loadAssets } from './build-worker';
import { exams, loadExam } from './content';

const assets = await loadAssets();
const byteLength = (text: string): number => new TextEncoder().encode(text).byteLength;
for (const exam of exams) {
  const content = await loadExam(exam);
  const { code, buildHash } = await buildWorker(content, assets);
  const dir = join('dist', exam);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'worker.js'), code);
  console.log(
    `${exam}: worker.js ${code.byteLength} bytes (app.js ${byteLength(assets.appJs)}, app.css ${byteLength(assets.appCss)}, 検証済み問題 ${content.questions.filter((q) => q.status === 'verified').length}問, ビルドハッシュ ${buildHash})`,
  );
}
