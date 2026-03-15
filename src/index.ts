import {
  BasePlugin,
  PluginContext,
  PluginResponse,
  PluginConfig,
} from "@phantasy/agent/plugins";
const logger = { info: (..._args: unknown[]) => undefined, warn: (..._args: unknown[]) => undefined, error: (..._args: unknown[]) => undefined };

interface RomanceAffectionConfig extends PluginConfig {
  apiBaseUrl?: string;
  apiKey?: string;
  fetchTtlMs?: number;
  defaultBoundaries?: Partial<RomanceBoundaries>;
}

interface RomanceBoundaries {
  allowPhysical: boolean;
  allowExplicit: boolean;
}

interface AffectionProfile {
  userId: string;
  walletAddress?: string;
  affectionPoints: number;
  affectionLevel: number;
  levelName: string;
  streak: number;
  trustLevel: number;
  romanceStage: "playful" | "tender" | "passionate";
  boundaries: RomanceBoundaries;
  lastUpdated: number;
  guest: boolean;
}

interface RomanceAffectionEvent {
  type: "date_scene" | "message" | "gift" | "milestone";
  points: number;
  reason: string;
  intensity: "low" | "medium" | "high";
  sessionId?: string;
  romanceStage: "playful" | "tender" | "passionate";
  tags?: string[];
  metadata?: Record<string, unknown>;
}

const DEFAULT_BOUNDARIES: RomanceBoundaries = {
  allowPhysical: true,
  allowExplicit: false,
};

const PROFILE_TTL_MS = 5 * 60 * 1000; // 5 minutes

export class RomanceAffectionPlugin extends BasePlugin {
  name = "romance-affection";
  version = "1.0.0";
  description =
    "Tracks romantic affection context and emits structured events for external companion backends";

  // Manifest metadata
  protected author = "Phantasy";
  protected workspace = "character" as const;
  protected extensionKind = "behavior" as const;
  protected permissions = ["internet"];
  protected configSchema = {
    type: "object",
    properties: {
      enabled: { type: "boolean", default: true },
      apiBaseUrl: {
        type: "string",
        title: "Affection API Base URL",
        format: "uri",
      },
      apiKey: { type: "string", title: "Affection API Key", format: "password" },
      fetchTtlMs: {
        type: "number",
        title: "Profile Cache TTL (ms)",
        default: 300000,
      },
      defaultBoundaries: {
        type: "object",
        properties: {
          allowPhysical: { type: "boolean", default: true },
          allowExplicit: { type: "boolean", default: false },
        },
      },
    },
  };

  protected config: RomanceAffectionConfig = {};
  private profileCache: Map<string, AffectionProfile> = new Map();
  private lastFetched: Map<string, number> = new Map();
  private apiBaseUrl?: string;
  private apiKey: string | undefined;

  // Scoring knobs (lightweight and easily testable)
  private readonly minPerTurn = 1;
  private readonly maxPerTurn = 18;
  private readonly minPerTurnNegative = -12;

  async onInit(
    agentConfig: any,
    config?: RomanceAffectionConfig,
  ): Promise<void> {
    await super.onInit(agentConfig, config);

    this.config = {
      enabled: true,
      apiBaseUrl:
        config?.apiBaseUrl ??
        process.env.ROMANCE_AFFECTION_API_BASE_URL,
      apiKey: config?.apiKey || process.env.ROMANCE_AFFECTION_API_KEY,
      fetchTtlMs: config?.fetchTtlMs || PROFILE_TTL_MS,
      defaultBoundaries: config?.defaultBoundaries,
      ...config,
    };

    this.apiBaseUrl = this.config.apiBaseUrl;
    this.apiKey = this.config.apiKey;
    this.enabled = this.config.enabled !== false;

    logger.info("[romance-affection] Initialized", {
      enabled: this.enabled,
      apiBaseUrl: this.apiBaseUrl,
      hasApiKey: Boolean(this.apiKey),
    });
  }

  async beforeChat(context: PluginContext): Promise<PluginResponse> {
    if (!this.enabled) return { shouldContinue: true };

    const userId = context.userId;
    if (!userId) return { shouldContinue: true };

    const profile = await this.getProfile(userId).catch((err) => {
      logger.warn(
        "[romance-affection] Failed to load profile in beforeChat",
        err,
      );
      return null;
    });

    if (!profile) return { shouldContinue: true };

    const relationshipNote = this.composeRelationshipNote(profile);

    return {
      shouldContinue: true,
      modifiedMessage: `${context.message}${relationshipNote}`,
      additionalMetadata: {
        romanceAffection: {
          profile,
        },
      },
    };
  }

  async afterChat(
    context: PluginContext,
    reply: string,
  ): Promise<PluginResponse> {
    if (!this.enabled) return { shouldContinue: true };

    const userId = context.userId;
    if (!userId) return { shouldContinue: true };

    const profile = await this.getProfile(userId).catch((err) => {
      logger.warn(
        "[romance-affection] Failed to load profile in afterChat",
        err,
      );
      return null;
    });

    if (!profile) return { shouldContinue: true };

    const events = this.detectAffectionEvents(context, reply, profile);

    if (events.length === 0) {
      return { shouldContinue: true };
    }

    const updatedProfile = { ...profile };
    for (const event of events) {
      updatedProfile.affectionPoints = Math.max(
        0,
        updatedProfile.affectionPoints + event.points,
      );
      updatedProfile.trustLevel = Math.max(
        0,
        Math.min(100, updatedProfile.trustLevel + Math.floor(event.points / 5)),
      );
      updatedProfile.affectionLevel = this.calculateLevel(
        updatedProfile.affectionPoints,
      );
      updatedProfile.levelName = this.levelName(updatedProfile.affectionLevel);
      updatedProfile.romanceStage = this.determineStage(
        updatedProfile.affectionPoints,
      );
      updatedProfile.boundaries = this.adjustBoundaries(updatedProfile);
      updatedProfile.lastUpdated = Date.now();
    }

    this.profileCache.set(userId, updatedProfile);

    return {
      shouldContinue: true,
      additionalMetadata: {
        romanceAffection: {
          events,
          profile: updatedProfile,
        },
      },
    };
  }

  private async getProfile(userId: string): Promise<AffectionProfile | null> {
    if (userId.startsWith("guest_")) {
      if (!this.profileCache.has(userId)) {
        this.profileCache.set(userId, this.buildDefaultProfile(userId, true));
      }
      return this.profileCache.get(userId)!;
    }

    const now = Date.now();
    const ttl = this.config.fetchTtlMs || PROFILE_TTL_MS;
    const cached = this.profileCache.get(userId);
    const last = this.lastFetched.get(userId) || 0;

    if (cached && now - last < ttl) {
      return cached;
    }

    const remote = await this.fetchRemoteProfile(userId);
    const profile = remote || this.buildDefaultProfile(userId, false);

    this.profileCache.set(userId, profile);
    this.lastFetched.set(userId, now);
    return profile;
  }

  private async fetchRemoteProfile(
    userId: string,
  ): Promise<AffectionProfile | null> {
    if (!this.apiBaseUrl) {
      return null;
    }

    try {
      const baseUrl = this.apiBaseUrl.endsWith("/")
        ? this.apiBaseUrl.slice(0, -1)
        : this.apiBaseUrl;
      const url = `${baseUrl}/affection/${encodeURIComponent(userId)}`;
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (this.apiKey) {
        headers["X-API-Key"] = this.apiKey;
        headers.Authorization = `Bearer ${this.apiKey}`;
      }

      const response = await fetch(url, { headers });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const payload = await response.json();
      const data = payload?.data || payload;
      const affectionLevel = Number(data?.affection_level || 0);
      const affectionPoints = Number(
        data?.current_points || affectionLevel * 100,
      );
      const trustLevel = Math.max(20, Math.min(90, affectionLevel * 10 + 10));

      return {
        userId,
        walletAddress: data?.wallet_address || userId,
        affectionPoints,
        affectionLevel: this.calculateLevel(affectionPoints),
        levelName: this.levelName(this.calculateLevel(affectionPoints)),
        streak: Number(data?.streak || 0),
        trustLevel,
        romanceStage: this.determineStage(affectionPoints),
        boundaries: this.adjustBoundaries({
          userId,
          walletAddress: data?.wallet_address || userId,
          affectionPoints,
          affectionLevel: this.calculateLevel(affectionPoints),
          levelName: this.levelName(this.calculateLevel(affectionPoints)),
          streak: Number(data?.streak || 0),
          trustLevel,
          romanceStage: this.determineStage(affectionPoints),
          boundaries: this.resolveBoundaries(),
          lastUpdated: Date.now(),
          guest: false,
        }),
        lastUpdated: Date.now(),
        guest: false,
      };
    } catch (error) {
      logger.warn("[romance-affection] Failed to fetch remote profile", {
        userId,
        error,
      });
      return null;
    }
  }

  private buildDefaultProfile(
    userId: string,
    guest: boolean,
  ): AffectionProfile {
    const basePoints = guest ? 80 : 200;
    return {
      userId,
      affectionPoints: basePoints,
      affectionLevel: this.calculateLevel(basePoints),
      levelName: this.levelName(this.calculateLevel(basePoints)),
      streak: 0,
      trustLevel: guest ? 30 : 45,
      romanceStage: this.determineStage(basePoints),
      boundaries: this.resolveBoundaries(),
      lastUpdated: Date.now(),
      guest,
    };
  }

  private resolveBoundaries(): RomanceBoundaries {
    const cfg = this.config.defaultBoundaries || {};
    return {
      allowPhysical:
        typeof cfg.allowPhysical === "boolean"
          ? cfg.allowPhysical
          : DEFAULT_BOUNDARIES.allowPhysical,
      allowExplicit:
        typeof cfg.allowExplicit === "boolean"
          ? cfg.allowExplicit
          : DEFAULT_BOUNDARIES.allowExplicit,
    };
  }

  private adjustBoundaries(profile: AffectionProfile): RomanceBoundaries {
    const boundaries = this.resolveBoundaries();

    if (profile.affectionPoints >= 4500) {
      boundaries.allowPhysical = true;
    }
    if (profile.affectionPoints >= 7800) {
      boundaries.allowExplicit = true;
    }

    return boundaries;
  }

  private composeRelationshipNote(profile: AffectionProfile): string {
    const boundarySummary = `Physical ${profile.boundaries.allowPhysical ? "✅" : "⚠️"}, Explicit ${profile.boundaries.allowExplicit ? "✅" : "🚫"}`;
    return `\n\n[relationship note: affection ${profile.affectionPoints} (level ${profile.levelName}), trust ${profile.trustLevel}, stage ${profile.romanceStage}. Boundaries: ${boundarySummary}. Keep continuity with shared memories and honor these limits.]`;
  }

  private detectAffectionEvents(
    context: PluginContext,
    reply: string,
    profile: AffectionProfile,
  ): RomanceAffectionEvent[] {
    const replyLower = (reply || "").toLowerCase();
    const userMessageLower = (context.message || "").toLowerCase();
    const metadata = (context.metadata || {}) as Record<string, unknown>;
    const sessionId = metadata?.adventureSessionId as string | undefined;

    let points = 0;
    const tags: string[] = [];
    const reasons: string[] = [];
    let type: RomanceAffectionEvent["type"] = "message";

    if (sessionId) {
      points += 4;
      tags.push("date");
      type = "date_scene";
      reasons.push("Active date session");
    }

    if (replyLower.includes("kiss") || replyLower.includes("press my lips")) {
      points += profile.boundaries.allowPhysical ? 12 : 2;
      tags.push("kiss");
      reasons.push("Romantic physical affection");
    }

    if (replyLower.includes("hug") || replyLower.includes("hold you")) {
      points += profile.boundaries.allowPhysical ? 8 : 2;
      tags.push("embrace");
      reasons.push("Physical comfort");
    }

    if (replyLower.includes("love you") || replyLower.includes("in love")) {
      points += 16;
      tags.push("confession");
      reasons.push("Love confession");
    }

    if (
      replyLower.includes("miss you") ||
      replyLower.includes("can't stop thinking")
    ) {
      points += 10;
      tags.push("longing");
      reasons.push("Attachment reinforcement");
    }

    if (userMessageLower.includes("gift") || replyLower.includes("gift")) {
      points += 14;
      tags.push("gift");
      reasons.push("Gift exchange");
      type = "gift";
    }

    if (
      replyLower.includes("later") &&
      (replyLower.includes("slow down") || replyLower.includes("not ready"))
    ) {
      points -= 6;
      tags.push("boundary");
      reasons.push("Boundary reinforcement");
    }

    if (replyLower.includes("sorry") && replyLower.includes("cancel")) {
      points -= 8;
      tags.push("cooldown");
      reasons.push("Plan cancelled");
    }

    // Holistic scoring helpers
    const datePresence = sessionId ? 2 : 0;
    const scoreHolistic = () => {
      // consider overall tone, length, stage/trust
      const positiveWords = [
        "love",
        "kiss",
        "hug",
        "sweet",
        "nice",
        "great",
        "amazing",
        "beautiful",
        "fun",
        "excited",
        "haha",
        "lol",
        "happy",
        "enjoy",
        "romantic",
        "cute",
        "adorable",
      ];
      const negativeWords = [
        "no",
        "not",
        "angry",
        "sad",
        "bored",
        "hate",
        "terrible",
        "awful",
        "cancel",
        "stop",
        "leave",
      ];
      const allText = `${userMessageLower} ${replyLower}`;
      const posCount = positiveWords.reduce(
        (n, w) => n + (allText.includes(w) ? 1 : 0),
        0,
      );
      const negCount = negativeWords.reduce(
        (n, w) => n + (allText.includes(w) ? 1 : 0),
        0,
      );
      const sentiment = posCount - negCount; // -inf..+inf (small ints)

      // Length/engagement weight (cap modestly)
      const lenWeight = Math.min(
        4,
        Math.floor((userMessageLower.length + replyLower.length) / 160),
      );

      // Stage/trust multipliers (soft influence)
      const stageMul =
        profile.romanceStage === "passionate"
          ? 1.4
          : profile.romanceStage === "tender"
            ? 1.2
            : 1.0;
      const trustMul =
        0.9 + Math.min(0.3, Math.max(0, profile.trustLevel) / 300); // 0.9..1.2

      // Sentiment contribution (bounded)
      const sentWeight =
        sentiment > 0 ? Math.min(3, sentiment) : Math.max(-3, sentiment);

      // Combine with any rule-based points above
      let holistic = points + lenWeight + sentWeight + datePresence;
      holistic = Math.round(holistic * stageMul * trustMul);
      return holistic;
    };
    let holistic = scoreHolistic();

    // Guarantee an event each turn: nudge zero to +1, bound extremes
    if (holistic === 0) holistic = this.minPerTurn; // guarantee at least +1
    holistic = Math.max(
      this.minPerTurnNegative,
      Math.min(this.maxPerTurn, holistic),
    );
    points = holistic;
    if (datePresence && !tags.includes("date")) tags.push("date");
    reasons.push("Holistic scoring");

    const intensity =
      Math.abs(points) >= 15
        ? "high"
        : Math.abs(points) >= 8
          ? "medium"
          : "low";

    const event: RomanceAffectionEvent = {
      type,
      points,
      reason: reasons.join("; ") || "Conversation update",
      intensity,
      sessionId,
      romanceStage: profile.romanceStage,
      tags: tags.length ? tags : undefined,
      metadata: {
        replySnippet: reply.slice(0, 160),
      },
    };

    return [event];
  }

  private calculateLevel(points: number): number {
    if (points >= 10000) return 6;
    if (points >= 8000) return 5;
    if (points >= 6000) return 4;
    if (points >= 4000) return 3;
    if (points >= 2000) return 2;
    return 1;
  }

  private levelName(level: number): string {
    switch (level) {
      case 6:
        return "Soulmate";
      case 5:
        return "Best Friend";
      case 4:
        return "Close Friend";
      case 3:
        return "Friend";
      case 2:
        return "Acquaintance";
      default:
        return "Stranger";
    }
  }

  private determineStage(points: number): "playful" | "tender" | "passionate" {
    if (points >= 7800) return "passionate";
    if (points >= 4200) return "tender";
    return "playful";
  }
}

export default RomanceAffectionPlugin;
