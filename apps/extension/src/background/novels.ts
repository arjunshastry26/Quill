import type { PipelineState } from "@charviz/shared";
import { getCharactersByNovel, moveCharacters } from "../db/charvizDb";
import type { NovelOf } from "../db/charvizDb";
import { movePainted } from "../db/paintedDb";
import { deriveNovelKey, oldNovelKey, resolveNovelKey } from "../lib/filter";
import { getSettings, setNovelOverride, updateSettings } from "../lib/settings";
import { getSnapshot, patchState } from "./state";

/*
 * Everything that is stored belongs to a novel by name. These keep it with its novel when the name
 * changes. Both must run in the save lane, and both can be repeated if Chrome stops them halfway.
 */

/** The run under the name its novel has now, which may have changed since the run started. */
export async function inNovelNow(run: PipelineState): Promise<PipelineState> {
  const { input } = run;
  // The sample has no page.
  if (!input.url) return run;
  const novelKey = resolveNovelKey(input.url, (await getSettings()).novelOverrides);
  return { ...run, input: { ...input, novelKey } };
}

async function move(novelOf: NovelOf): Promise<void> {
  await moveCharacters(novelOf);
  await movePainted(novelOf);
  const moved = <T extends PipelineState | null>(run: T): T =>
    run && { ...run, input: { ...run.input, novelKey: novelOf(run.input.novelKey, run.input.url) } };
  const { current, history, codexRevision } = getSnapshot();
  patchState({
    current: moved(current),
    history: history.map(moved),
    codexRevision: codexRevision + 1,
  });
}

/** Renames the novel of this page and takes its characters along. An empty name restores the detected one. */
export async function renameNovel(url: string, name: string): Promise<void> {
  const before = resolveNovelKey(url, (await getSettings()).novelOverrides);
  const { novelOverrides } = await setNovelOverride(url, name);
  const after = resolveNovelKey(url, novelOverrides);
  // Under the detected name there may be characters that an earlier rename left behind.
  const left = new Set([before, deriveNovelKey(url)]);
  await move((novelKey, source) =>
    // Another site's pages can share the old name, and they keep it.
    left.has(novelKey) && resolveNovelKey(source, novelOverrides) !== novelKey ? after : novelKey,
  );
}

/** Brings characters saved by an earlier version to the novel that their page belongs to now. */
export async function adoptOldNovels(): Promise<void> {
  const before = (await getSettings()).novelOverrides;
  const overrides = { ...before };
  for (const [old, name] of Object.entries(before)) {
    for (const { sourceUrl } of await getCharactersByNovel(name)) {
      if (oldNovelKey(sourceUrl) === old) overrides[deriveNovelKey(sourceUrl)] ??= name;
    }
  }
  if (Object.keys(overrides).length > Object.keys(before).length) {
    await updateSettings({ novelOverrides: overrides });
  }
  await move((novelKey, source) => {
    if (!source) return novelKey;
    const old = oldNovelKey(source);
    const earlier = [old, deriveNovelKey(source), before[old]];
    return earlier.includes(novelKey) ? resolveNovelKey(source, overrides) : novelKey;
  });
}
