import { Agent } from "./agent/orchestrator";
import { systemClock, type Clock } from "./clock";
import { loadConfig, type Config } from "./config";
import { JobQueue } from "./jobs";
import { AnthropicLlm, type Llm } from "./llm/client";
import { OpenAiCompatLlm } from "./llm/openai";
import { openDb } from "./memory/db";
import { extractEpisode } from "./memory/extract";
import { Store } from "./memory/store";
import { BraveProvider, ExaProvider, TavilyProvider } from "./search/providers";
import { SearchService } from "./search/service";
import type { SearchProvider } from "./search/types";
import { Sweeper } from "./watch/sweeper";

export interface App {
  config: Config;
  store: Store;
  llm: Llm;
  search: SearchService | null;
  clock: Clock;
  agent: Agent;
  queue: JobQueue;
  sweeper: Sweeper;
  /** An agent bound to a different clock (time travel, seed, eval). */
  agentAt(clock: Clock): Agent;
}

export interface AppOverrides {
  config?: Partial<Config>;
  clock?: Clock;
  llm?: Llm;
  /** Inject a provider (tests), or null to force server-side search. */
  provider?: SearchProvider | null;
}

export function buildProvider(config: Config): SearchProvider | null {
  switch (config.searchProvider) {
    case "tavily":
      return new TavilyProvider(config.searchKeys.tavily!);
    case "exa":
      return new ExaProvider(config.searchKeys.exa!);
    case "brave":
      return new BraveProvider(config.searchKeys.brave!);
    default:
      return null;
  }
}

/** Composition root: every dependency is created here and injected downward. */
export function createApp(overrides: AppOverrides = {}): App {
  const config: Config = { ...loadConfig(), ...overrides.config };
  const clock = overrides.clock ?? systemClock;
  const store = new Store(openDb(config.dbPath));
  const llm =
    overrides.llm ??
    (config.llmProvider === "openai"
      ? new OpenAiCompatLlm({ baseUrl: config.openai.baseUrl, apiKey: config.openai.apiKey!, maxTokens: config.openai.maxTokens, extraBody: config.openai.extraBody })
      : new AnthropicLlm({ apiKey: config.anthropicApiKey, fastMode: config.fastMode }));
  const provider = overrides.provider === undefined ? buildProvider(config) : overrides.provider;
  const search = provider ? new SearchService(provider, store, clock) : null;
  const queue = new JobQueue();
  const sweeper = new Sweeper({ store, llm, search, config, clock, queue });

  const extract = (episodeId: string) =>
    queue.push(
      `extract:${episodeId}`,
      async () => {
        const before = store.listWatches().length;
        await extractEpisode({ store, llm, model: config.backgroundModel, now: () => clock.now() }, episodeId);
        sweeper.emit({ type: "memory", episodeId });
        const watches = store.listWatches();
        if (watches.length > before) sweeper.emit({ type: "watch", watch: watches[0]!, state: "created" });
      },
      { key: `extract:${episodeId}`, retries: 1 },
    );

  const agentAt = (c: Clock) => new Agent({ config, store, llm, search, clock: c, onEpisodeComplete: extract });
  const agent = agentAt(clock);

  // Durability: finish any extraction a previous run didn't get to.
  for (const ep of store.pendingExtraction()) extract(ep.id);

  return { config, store, llm, search, clock, agent, queue, sweeper, agentAt };
}
