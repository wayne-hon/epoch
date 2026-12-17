import { type MatchedNote, matchResponse } from "@epoch/agent/knowledge";
import { apiError, client } from "./api";

const api = client.api.v1.knowledge;
export type Library = "engineering" | "business";
export type Edit = Parameters<typeof api.$post>[0]["json"];
export type Article = NonNullable<Awaited<ReturnType<typeof browse>>["article"]>;
export async function browse(library: Library, q: string, id?: string) {
  const response = await api.$get({ query: { library, q, id } });
  if (!response.ok) throw await apiError(response);
  return response.json();
}
export class FindingMatch extends Error {
  constructor(
    readonly note: MatchedNote,
    readonly exact: boolean,
  ) {
    super("Review existing finding");
  }
}
export async function write(command: Edit) {
  const response = await api.$post({ json: command });
  if (response.status === 409) {
    const parsed = matchResponse.safeParse(await response.clone().json());
    if (parsed.success)
      throw new FindingMatch(
        parsed.data.error.details,
        parsed.data.error.code === "DUPLICATE_CLAIM",
      );
  }
  if (!response.ok) throw await apiError(response);
  return (await response.json()).id;
}
export function articleURL(library: Library, id?: string) {
  const params = new URLSearchParams({ library });
  if (id) params.set("id", id);
  return `/knowledge?${params}`;
}
export function resolveArticleLink(library: Library, article: Article, href: string) {
  if (/^https?:\/\//i.test(href)) return href;
  if (article.revision !== null || !href || href.startsWith("/")) return undefined;
  const target = new URL(href, `https://epoch.invalid/docs/${article.id}`);
  if (!target.pathname.startsWith("/docs/")) return undefined;
  const id = target.pathname.slice(6);
  return article.related.includes(id) ? articleURL(library, id) : undefined;
}
