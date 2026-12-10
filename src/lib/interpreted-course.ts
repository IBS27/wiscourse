import type { CourseMap } from "../../convex/lib/courseMap";
import type { Doc } from "../../convex/_generated/dataModel";
import { formatDay as formatDayTable } from "@/lib/dates";
import {
  itemTarget,
  type ModuleWithItems,
} from "@/components/course/module-utils";

export type MapResource = { id: string; title: string; href: string };
export type Interpretation = Pick<
  Doc<"courseInterpretations">,
  "map" | "resources" | "sourceRevision" | "resultRevision"
>;
const normalizeTitle = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/** False when every section only restates a whole page, which the original Overview already shows better. */
export function addsStructure(
  map: CourseMap,
  resources: MapResource[],
): boolean {
  // Fast short-circuit before building resource title Map.
  for (let i = 0; i < map.sections.length; i++) {
    if (map.sections[i].entries?.length) return true;
  }
  const titles = new Map(resources.map((r) => [r.id, normalizeTitle(r.title)]));
  return map.sections.some(
    (s) =>
      !s.resourceIds.some(
        (id) =>
          (id.startsWith("page:") || id.startsWith("course:")) &&
          titles.get(id) === normalizeTitle(s.title),
      ),
  );
}
export function usableInterpretation(
  state: Interpretation | null | undefined,
): state is Interpretation & { map: CourseMap; resources: MapResource[] } {
  return (
    !!state?.map?.sections.length &&
    !!state.resources?.length &&
    state.resultRevision === state.sourceRevision &&
    addsStructure(state.map, state.resources)
  );
}
export interface ResourceIndex {
  byId: Map<string, MapResource>;
  modulesById: Map<number, ModuleWithItems>;
  itemsById: Map<number, ModuleWithItems["items"][number]>;
}

export function buildResourceIndex(
  resources: MapResource[],
  modules: ModuleWithItems[],
): ResourceIndex {
  const byId = new Map<string, MapResource>();
  for (const r of resources) byId.set(r.id, r);
  const modulesById = new Map<number, ModuleWithItems>();
  const itemsById = new Map<number, ModuleWithItems["items"][number]>();
  for (const m of modules) {
    modulesById.set(m.canvasId, m);
    for (const i of m.items) itemsById.set(i.canvasId, i);
  }
  return { byId, modulesById, itemsById };
}

export function sectionResources(
  ids: string[],
  resources: MapResource[],
  modules: ModuleWithItems[],
  courseId: string,
  index?: ResourceIndex,
): MapResource[] {
  const { byId, modulesById, itemsById } = index ?? buildResourceIndex(resources, modules);
  const result: MapResource[] = [];
  const seen = new Set<string>();
  const add = (id: string) => {
    const module = id.startsWith("module:")
      ? modulesById.get(Number(id.slice(7)))
      : undefined;
    if (module && module.state !== "locked") {
      module.items.forEach((i) => add(`item:${i.canvasId}`));
      return;
    }
    let r = byId.get(id);
    const item = id.startsWith("item:")
      ? itemsById.get(Number(id.slice(5)))
      : undefined;
    if (item) {
      if (item.type === "SubHeader" || item.published === false) return;
      const target = itemTarget(item, courseId);
      if (target.kind !== "none")
        r = {
          id:
            item.type === "Page" && item.pageUrl ? `page:${item.pageUrl}` : id,
          title: item.title,
          href:
            target.kind === "internal"
              ? target.to + (target.search ? `?file=${target.search.file}` : "")
              : target.href,
        };
    }
    if (
      r &&
      (/^\/(?!\/)/.test(r.href) || /^https?:\/\//i.test(r.href)) &&
      !seen.has(r.href)
    ) {
      seen.add(r.href);
      result.push(r);
    }
  };
  ids.forEach(add);
  return result;
}
/** The current dated section, else the next upcoming one, else the instructor's main group. */
export function defaultSection(map: CourseMap, today: string): string {
  let nextUpcoming: CourseMap["sections"][number] | undefined;
  for (let i = 0; i < map.sections.length; i++) {
    const s = map.sections[i];
    const td = s.teachingDates;
    if (!td) continue;
    if (td.start <= today && td.end >= today) return s.id;
    if (td.start > today && (!nextUpcoming || td.start < nextUpcoming.teachingDates!.start)) {
      nextUpcoming = s;
    }
  }
  if (nextUpcoming) return nextUpcoming.id;
  return (
    map.sections.find((s) => /^chapter\s+\d/i.test(s.title)) ??
    map.sections.find((s) => /^lectures?$/i.test(s.title)) ??
    map.sections[0]
  ).id;
}

/** "Tue, Sep 22" for a YYYY-MM-DD key, independent of the viewer's zone. */
export function formatDay(key: string): string {
  return formatDayTable(key);
}

/** Extract an existing instructor section, never generate or rewrite its content. */
export function instructorSection(html: string, title: string): string | null {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const heading = [...doc.querySelectorAll("h1,h2,h3,h4,h5,h6,p")].find(
    (e) => normalizeTitle(e.textContent ?? "") === normalizeTitle(title),
  );
  if (!heading) return null;
  const isHeading = (e: Element) =>
    /^H[1-6]$/.test(e.tagName) ||
    (e.tagName === "P" &&
      !!e.querySelector('[style*="24pt"], [style*="32px"]'));
  const parts: string[] = [];
  for (
    let node = heading.nextElementSibling;
    node && !isHeading(node);
    node = node.nextElementSibling
  )
    parts.push(node.outerHTML);
  return parts.join("").trim() || null;
}
