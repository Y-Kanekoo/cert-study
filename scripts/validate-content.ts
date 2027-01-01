import Ajv from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { join } from 'node:path';
import { leafIds, topicMap, topicQuestionCounts, validateQuestionLinks } from '../src/shared/content';
import { validateExamConfigs } from '../src/shared/seo';
import type { ExamConfig, ExamId } from '../src/shared/types';
import { exams, loadExam, readJson } from './content';
import { detectDuplicates } from './duplicates';
import { detectAnswerClues, detectDuplicateChoiceNotes } from './quality';
import { validateResources } from './resources';

async function main(): Promise<void> {
  const schema = await readJson<Record<string, unknown>>(join('content', 'schema', 'question.schema.json'));
  const resourcesSchema = await readJson<Record<string, unknown>>(
    join('content', 'schema', 'resources.schema.json'),
  );
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);
  const validate = ajv.compile(schema);
  const validateResourcesSchema = ajv.compile(resourcesSchema);
  let errors = 0;
  const configs: Partial<Record<ExamId, ExamConfig>> = {};
  for (const exam of exams) {
    const { config, syllabus, questions, resources } = await loadExam(exam);
    configs[exam] = config;
    if (!validate(questions)) {
      for (const error of validate.errors ?? [])
        console.error(`${exam}: ${error.instancePath} ${error.message}`);
      errors++;
    }
    for (const message of validateQuestionLinks(questions, syllabus)) {
      console.error(message);
      errors++;
    }
    const duplicates = detectDuplicates(questions);
    for (const message of duplicates.errors) {
      console.error(message);
      errors++;
    }
    for (const message of duplicates.warnings) console.warn(message);
    const qualityWarnings = detectAnswerClues(questions);
    for (const message of qualityWarnings) console.warn(message);
    console.log(`${exam}: 正答の手掛かりの警告 ${qualityWarnings.length}件`);
    const noteWarnings = detectDuplicateChoiceNotes(questions);
    for (const message of noteWarnings) console.warn(message);
    console.log(`${exam}: 正誤理由の重複の警告 ${noteWarnings.length}件`);
    const verified = questions.filter((q) => q.status === 'verified');
    const map = topicMap(syllabus);
    // 形が崩れたまま個別の規則を調べると例外になるため、スキーマを通ったときだけ続ける。
    const resourceErrors = !resources
      ? [`${exam}: resources.json がありません`]
      : validateResourcesSchema(resources)
        ? validateResources(resources, exam, new Set(topicQuestionCounts(verified, map).keys()))
        : (validateResourcesSchema.errors ?? []).map(
            (error) => `${exam}: resources.json: ${error.instancePath} ${error.message}`,
          );
    for (const message of resourceErrors) {
      console.error(message);
      errors++;
    }
    const answerCounts = [0, 0, 0, 0];
    for (const q of questions) if (q.type === 'mcq' && q.answer !== undefined) answerCounts[q.answer]++;
    const major =
      config.exam === syllabus.exam
        ? syllabus.tree
            .map(
              (node) =>
                `${node.title}: ${verified.filter((q) => map.get(q.topic)?.[0]?.id === node.id).length}`,
            )
            .join(' / ')
        : '試験 ID 不一致';
    if (config.exam !== syllabus.exam) errors++;
    console.log(
      `${exam}: 全${questions.length}問 / 検証済み${verified.length}問 / 正解位置 ${answerCounts.join(', ')} / ${major}`,
    );
    for (const leaf of leafIds(syllabus))
      if (!verified.some((q) => q.topic === leaf)) console.warn(`${exam}: 検証済み問題なし ${leaf}`);
  }
  for (const message of validateExamConfigs(configs)) {
    console.error(message);
    errors++;
  }
  if (errors) {
    console.error(`${errors}件のエラー`);
    process.exitCode = 1;
  }
}
await main();
