export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
}

export interface WebFetchResult {
  url: string;
  status: number;
  contentType: string;
  body: string;
}

export interface WebToolAdapter {
  search(query: string, maxResults?: number, signal?: AbortSignal): Promise<WebSearchResult[]>;
  fetch(url: string, signal?: AbortSignal): Promise<WebFetchResult>;
}

function stripHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function createDefaultWebToolAdapter(): WebToolAdapter {
  return {
    async search(query: string, maxResults = 5, signal?: AbortSignal): Promise<WebSearchResult[]> {
      const endpoint = `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`;
      const res = await fetch(endpoint, {
        headers: { "user-agent": "ZivatronHarness/0.1" },
        signal
      });
      if (!res.ok) {
        throw new Error(`Web search failed with HTTP ${res.status}`);
      }
      const data = (await res.json()) as {
        Heading?: string;
        AbstractText?: string;
        AbstractURL?: string;
        RelatedTopics?: Array<{ Text?: string; FirstURL?: string }>;
      };

      const results: WebSearchResult[] = [];
      if (data.AbstractText && data.AbstractURL) {
        results.push({
          title: data.Heading || query,
          url: data.AbstractURL,
          snippet: data.AbstractText
        });
      }
      for (const topic of data.RelatedTopics ?? []) {
        if (results.length >= maxResults) break;
        if (topic.Text && topic.FirstURL) {
          results.push({
            title: topic.Text.slice(0, 80),
            url: topic.FirstURL,
            snippet: topic.Text
          });
        }
      }
      return results;
    },

    async fetch(url: string, signal?: AbortSignal): Promise<WebFetchResult> {
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
      }
      const res = await fetch(parsed.toString(), {
        headers: { "user-agent": "ZivatronHarness/0.1" },
        signal
      });
      const contentType = res.headers.get("content-type") ?? "text/plain";
      const raw = await res.text();
      const body = contentType.includes("text/html") ? stripHtml(raw) : raw;
      return {
        url: parsed.toString(),
        status: res.status,
        contentType,
        body
      };
    }
  };
}
