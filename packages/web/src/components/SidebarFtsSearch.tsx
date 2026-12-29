import React, { useEffect, useState } from "react";
import type { FtsSearchHitInfo, ZivatronAcpClient } from "../acp-client.ts";

export interface SidebarFtsSearchProps {
  client: ZivatronAcpClient | null;
  onSelectSession: (sessionId: string) => void | Promise<void>;
}

export function SidebarFtsSearch({ client, onSelectSession }: SidebarFtsSearchProps) {
  const [query, setQuery] = useState<string>("");
  const [results, setResults] = useState<FtsSearchHitInfo[]>([]);
  const [searching, setSearching] = useState<boolean>(false);

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed || !client) {
      setResults([]);
      setSearching(false);
      return;
    }

    let cancelled = false;
    setSearching(true);

    const timer = setTimeout(() => {
      void client
        .searchFts({ query: trimmed, limit: 10 })
        .then((res) => {
          if (!cancelled) {
            setResults(res.results);
          }
        })
        .catch(() => {
          if (!cancelled) {
            setResults([]);
          }
        })
        .finally(() => {
          if (!cancelled) {
            setSearching(false);
          }
        });
    }, 60);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [client, query]);

  const showPopover = query.trim().length > 0;

  return (
    <div className="search-wrap">
      <input
        type="text"
        className="search-input"
        placeholder="Search sessions..."
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        aria-label="Search past sessions with FTS5"
      />
      <span className="search-kbd">FTS5</span>

      {showPopover && (
        <div
          className="fts-results-popover"
          role="region"
          aria-label="FTS5 Search Results"
        >
          {searching && results.length === 0 ? (
            <div className="fts-result-snippet" style={{ padding: "6px 8px" }}>
              Searching transcripts…
            </div>
          ) : results.length === 0 ? (
            <div className="fts-result-snippet" style={{ padding: "6px 8px" }}>
              No matching past sessions.
            </div>
          ) : (
            results.map((hit) => (
              <button
                type="button"
                key={hit.eventId}
                className="fts-result-item"
                onClick={() => {
                  setQuery("");
                  setResults([]);
                  void onSelectSession(hit.sessionId);
                }}
              >
                <div className="fts-result-head">
                  <span>{hit.sessionTitle}</span>
                  <span className="mono-meta">{hit.workspaceId}</span>
                </div>
                <span className="fts-result-snippet">{hit.snippet}</span>
              </button>
            ))
          )}
        </div>
      )}
    </div>
  );
}
