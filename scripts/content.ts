import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ExamResources } from '../src/shared/resources';
import type { ExamConfig, ExamId, Question, Syllabus } from '../src/shared/types';

export const exams: ExamId[] = ['fe', 'ap', 'jstqb'];
export async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, 'utf8')) as T;
}
async function optional<T>(value: Promise<T>): Promise<T | undefined> {
  try {
    return await value;
  } catch (error) {
    if ((error as { code?: string }).code !== 'ENOENT') throw error;
    return undefined;
  }
}
export async function loadExam(
  exam: ExamId,
): Promise<{ config: ExamConfig; syllabus: Syllabus; questions: Question[]; resources?: ExamResources }> {
  const root = join('content', exam);
  const [config, syllabus, resources] = await Promise.all([
    readJson<ExamConfig>(join(root, 'exam.json')),
    readJson<Syllabus>(join(root, 'syllabus.json')),
    optional(readJson<ExamResources>(join(root, 'resources.json'))),
  ]);
  const dir = join(root, 'questions');
  const files = ((await optional(readdir(dir))) ?? []).filter((name) => name.endsWith('.json')).sort();
  const questions = (await Promise.all(files.map((name) => readJson<Question[]>(join(dir, name))))).flat();
  return { config, syllabus, questions, resources };
}
