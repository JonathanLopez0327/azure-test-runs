import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { AstBuilder, GherkinClassicTokenMatcher, Parser } from '@cucumber/gherkin';
import { IdGenerator } from '@cucumber/messages';
import type { Step, Tag } from '@cucumber/messages';
import { normalizeTag } from '../links.js';

export interface GherkinStep {
  keyword: string;
  text: string;
}

export interface ScenarioInfo {
  file: string;
  line: number;
  tagLine?: number;
  name: string;
  tags: string[];
  isOutline: boolean;
  steps: (GherkinStep & { type: string })[];
  examples: { header: string[]; rows: string[][] }[];
}

function listFeatures(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir).sort()) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...listFeatures(full));
    else if (entry.endsWith('.feature')) out.push(full);
  }
  return out;
}

function toSteps(steps: readonly Step[]): ScenarioInfo['steps'] {
  return steps.map((s) => ({
    keyword: s.keyword.trim(),
    text: s.text,
    type: String(s.keywordType ?? 'Unknown'),
  }));
}

const tagNames = (tags: readonly Tag[]): string[] => tags.map((t) => normalizeTag(t.name));

/** Recorre `dir` y devuelve todos los escenarios de los `.feature` (cualquier idioma). */
export function scanFeatures(dir: string): ScenarioInfo[] {
  const result: ScenarioInfo[] = [];
  for (const file of listFeatures(dir)) {
    const parser = new Parser(new AstBuilder(IdGenerator.uuid()), new GherkinClassicTokenMatcher());
    const feature = parser.parse(readFileSync(file, 'utf8')).feature;
    if (!feature) continue;
    const featureTags = tagNames(feature.tags);

    const visit = (children: typeof feature.children, inherited: string[], background: ScenarioInfo['steps']) => {
      let bg = background;
      for (const child of children) {
        if (child.background) bg = toSteps(child.background.steps);
        if (child.rule) {
          const ruleBg = child.rule.children.find((c) => c.background)?.background;
          visit(
            child.rule.children,
            [...inherited, ...tagNames(child.rule.tags)],
            ruleBg ? [...bg, ...toSteps(ruleBg.steps)] : bg,
          );
        }
        const sc = child.scenario;
        if (!sc) continue;
        const lastTag = sc.tags.length ? sc.tags[sc.tags.length - 1]! : undefined;
        result.push({
          file,
          line: sc.location.line,
          ...(lastTag ? { tagLine: lastTag.location.line } : {}),
          name: sc.name,
          tags: [...inherited, ...tagNames(sc.tags)],
          isOutline: sc.examples.length > 0,
          steps: [...bg, ...toSteps(sc.steps)],
          examples: sc.examples.map((e) => ({
            header: e.tableHeader ? e.tableHeader.cells.map((c) => c.value) : [],
            rows: e.tableBody.map((r) => r.cells.map((c) => c.value)),
          })),
        });
      }
    };
    visit(feature.children, featureTags, []);
  }
  return result;
}
