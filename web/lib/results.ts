// The intent results under the answer card: which other titles of the same intent the page
// resolves, and the order the sections appear in. Pure, so the tests use the same rules. The
// titles come from the dictionary's qualifiers, never from a list kept here.

export type QualifierDictionary = {
  root: string;
  qualifiers: { organic: Record<string, string[]>; sponsored: Record<string, string[]> };
};

export type TitleRef = { qualifier: string; family: "organic" | "sponsored"; name: string };

export type ResultSection =
  | { kind: "sponsored"; titles: TitleRef[] }
  | { kind: "ranked"; titles: TitleRef[] }
  | { kind: "providers" };

/**
 * The sections shown under the main answer for `intent`, in page order: Sponsored, then the other
 * ranked (organic) titles, then all providers. The main answer's own name is left out, and a
 * section with no titles left is dropped.
 */
export function resultSections(intent: string, mainName: string, dict: QualifierDictionary): ResultSection[] {
  const titles = (family: TitleRef["family"]): TitleRef[] =>
    Object.keys(dict.qualifiers[family])
      .map((qualifier) => ({ qualifier, family, name: `${qualifier}.${intent}.${dict.root}` }))
      .filter((t) => t.name !== mainName);
  const sections: ResultSection[] = [];
  const sponsored = titles("sponsored");
  if (sponsored.length) sections.push({ kind: "sponsored", titles: sponsored });
  const ranked = titles("organic");
  if (ranked.length) sections.push({ kind: "ranked", titles: ranked });
  sections.push({ kind: "providers" });
  return sections;
}
