#!/usr/bin/env node

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const profileCandidates = [
  path.join(rootDir, "config", "profile.json"),
  path.join(rootDir, "config", "profile.example.json"),
];
const dataDir = path.join(rootDir, "data");
const trackerDir = path.join(rootDir, "tracker");
const trackerPath = path.join(trackerDir, "client-tracker.json");
const outreachDir = path.join(rootDir, "outreach");
const reportsDir = path.join(rootDir, "reports");
const BLOCKED_SOURCE_TOKENS = ["电鸭", "eleduck"];
const BLOCKED_EXTERNAL_HOSTS = new Set(["eleduck.com", "www.eleduck.com"]);

const args = parseArgs(process.argv.slice(2));
const profile = await loadProfile();

async function main() {
  await Promise.all([
    fs.mkdir(dataDir, { recursive: true }),
    fs.mkdir(trackerDir, { recursive: true }),
    fs.mkdir(outreachDir, { recursive: true }),
    fs.mkdir(reportsDir, { recursive: true }),
  ]);

  const [remoteInfoLeadsRaw, remoteChinaLeadsRaw] = await Promise.all([
    fetchRemoteInfoLeads(args.limitPerSource),
    fetchRemoteChinaLeads(args.limitPerSource, args.days),
  ]);
  const remoteInfoLeads = filterBlockedLeads(remoteInfoLeadsRaw).slice(
    0,
    args.limitPerSource,
  );
  const remoteChinaLeads = filterBlockedLeads(remoteChinaLeadsRaw).slice(
    0,
    args.limitPerSource,
  );

  const generatedAt = new Date().toISOString();
  const dateStamp = args.date ?? chinaDateString();
  const leads = dedupeLeads([...remoteInfoLeads, ...remoteChinaLeads])
    .map((lead) => classifyLead(lead, profile))
    .filter((lead) => lead.score >= args.minScore && lead.segmentId)
    .sort((a, b) => b.score - a.score || compareDatesDesc(a.postedAt, b.postedAt));

  const leadPayload = {
    generatedAt,
    sourceCount: {
      remoteInfo: remoteInfoLeads.length,
      remoteChina: remoteChinaLeads.length,
      merged: leads.length,
    },
    leads,
  };

  const leadPath = path.join(dataDir, `${dateStamp}-client-leads.json`);
  await fs.writeFile(leadPath, `${JSON.stringify(leadPayload, null, 2)}\n`, "utf8");

  const tracker = await mergeTracker(leads, leadPath);
  const outreachPath = await writeOutreach(leads, tracker, generatedAt, dateStamp);
  const reportPath = await writeDailyReport(
    leads,
    tracker,
    generatedAt,
    dateStamp,
    leadPayload.sourceCount,
  );

  console.log(
    JSON.stringify(
      {
        leadPath,
        trackerPath,
        outreachPath,
        reportPath,
        generatedAt,
        counts: leadPayload.sourceCount,
        trackerTotal: tracker.summary.total,
        carryover: Math.max(0, tracker.summary.total - leads.length),
        top: leads.slice(0, 5).map((lead) => ({
          leadId: lead.id,
          title: lead.title,
          company: lead.company,
          segment: lead.segmentLabel,
          score: lead.score,
          action: lead.recommendedAction,
        })),
      },
      null,
      2,
    ),
  );
}

async function loadProfile() {
  for (const candidate of profileCandidates) {
    try {
      const raw = await fs.readFile(candidate, "utf8");
      return JSON.parse(raw);
    } catch {
      // Try the next candidate.
    }
  }

  throw new Error(
    `Missing income-engine profile config. Tried:\n${profileCandidates
      .map((candidate) => `- ${candidate}`)
      .join("\n")}`,
  );
}

function parseArgs(argv) {
  const parsed = {
    limitPerSource: 12,
    days: 2,
    minScore: 20,
    date: null,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--limit" && argv[i + 1]) {
      parsed.limitPerSource = Number.parseInt(argv[++i], 10);
      continue;
    }
    if (arg === "--days" && argv[i + 1]) {
      parsed.days = Number.parseInt(argv[++i], 10);
      continue;
    }
    if (arg === "--min-score" && argv[i + 1]) {
      parsed.minScore = Number.parseInt(argv[++i], 10);
      continue;
    }
    if (arg === "--date" && argv[i + 1]) {
      parsed.date = argv[++i];
    }
  }

  return parsed;
}

function classifyLead(lead, profileData) {
  const haystack = [
    lead.title,
    lead.company,
    lead.sourceLabel,
    lead.summary,
    lead.postedText,
    ...(lead.labels ?? []),
  ]
    .filter(Boolean)
    .join(" | ")
    .toLowerCase();

  const segment = pickSegment(haystack, profileData.segments);
  const positiveHits = countHits(haystack, profileData.positiveKeywords);
  const negativeHits = countHits(haystack, profileData.negativeKeywords);
  const buyerHits = segment ? countHits(haystack, segment.buyerKeywords ?? []) : 0;

  let score = 0;
  const reasons = [];

  if (segment) {
    score += 18 + segment.hitCount * 9 + segment.coreHitCount * 6;
    reasons.push(`segment:${segment.id}:${segment.hitCount}`);
    reasons.push(`core:${segment.coreHitCount}`);
  }

  if (buyerHits > 0) {
    score += Math.min(12, buyerHits * 4);
    reasons.push(`buyer:${buyerHits}`);
  }

  if (positiveHits > 0) {
    score += Math.min(20, positiveHits * 4);
    reasons.push(`positive:${positiveHits}`);
  }

  if (lead.company) {
    score += 3;
    reasons.push("has-company");
  }

  if (lead.externalUrl) {
    score += 4;
    reasons.push("source-link");
  }

  if (/boss|直聘|拉勾|智联|招聘/.test(haystack)) {
    score += 5;
    reasons.push("hiring-signal");
  }

  if (/电商|运营|商品|竞品|价格|活动|上新/.test(haystack)) {
    score += 5;
    reasons.push("ecommerce-signal");
  }

  if (/招标|投标|采购|项目申报|资格预审|公告/.test(haystack)) {
    score += 5;
    reasons.push("bidding-signal");
  }

  if (/本地生活|门店|团购|美团|点评|店长|商家/.test(haystack)) {
    score += 5;
    reasons.push("local-business-signal");
  }

  if (negativeHits > 0) {
    score -= Math.min(30, negativeHits * 8);
    reasons.push(`negative:${negativeHits}`);
  }

  const recommendedAction = pickAction(score, segment, buyerHits);

  return {
    ...lead,
    score,
    scoreReasons: reasons,
    recommendedAction,
    segmentId: segment?.id ?? null,
    segmentLabel: segment?.label ?? null,
    pain: segment?.pain ?? null,
    valueLine: segment?.valueLine ?? null,
    signal: segment?.signal ?? null,
    manualRoute: segment?.manualRoute ?? null,
    replyUseCase: segment?.replyUseCase ?? null,
    buyerHits,
    contactHint: buildContactHint(segment, lead),
    whyNow: buildWhyNow(segment, lead),
  };
}

function pickSegment(haystack, segments) {
  let best = null;

  for (const segment of segments) {
    const coreHitCount = countHits(haystack, segment.coreKeywords ?? segment.keywords);
    if (coreHitCount === 0) {
      continue;
    }
    const hitCount = countHits(haystack, segment.keywords);
    if (!best || hitCount > best.hitCount) {
      best = {
        ...segment,
        hitCount,
        coreHitCount,
      };
    }
  }

  return best;
}

function pickAction(score, segment, buyerHits = 0) {
  if (!segment || score < 20) {
    return "skip";
  }
  if (score >= 50 && buyerHits > 0) {
    return "today-send-message";
  }
  if (score >= 35) {
    return "today-manual-check";
  }
  return "queue";
}

function buildContactHint(segment, lead) {
  const company = lead.company ? `${lead.company}` : "这家公司";

  if (!segment) {
    return "先人工判断再决定是否联系。";
  }

  if (segment.id === "ecommerce") {
    return `先去 BOSS 或脉脉搜 ${company}，优先找电商运营、商品运营、品牌运营或老板本人。`;
  }

  if (segment.id === "recruiting") {
    return `先去 BOSS 或脉脉搜 ${company}，优先找招聘负责人、HRBP、小猎头或创始人助理。`;
  }

  if (segment.id === "bidding") {
    return `先去 BOSS 或脉脉搜 ${company}，优先找投标专员、商务投标、项目申报或商务负责人。`;
  }

  return `先去同城群、脉脉或 BOSS 搜 ${company}，优先找店长、门店运营、活动运营或老板本人。`;
}

function buildWhyNow(segment, lead) {
  const company = lead.company ? `${lead.company}` : "对方团队";

  if (!segment) {
    return `${company} 需要人工判断，先别浪费消息额度。`;
  }

  if (segment.id === "ecommerce") {
    return `${company} 的公开招聘里出现了电商或商品信号，说明竞品和活动节奏对它有直接价值。`;
  }

  if (segment.id === "recruiting") {
    return `${company} 正在处理招聘相关需求，同行岗位和薪资变化就是它的市场情报。`;
  }

  if (segment.id === "bidding") {
    return `${company} 靠招标和通知窗口吃饭，漏一次公告的损失就可能高于试跑费。`;
  }

  return `${company} 处在同城竞争环境里，信息慢半拍就容易被同行抢走活动和流量。`;
}

async function mergeTracker(leads, leadPath) {
  const current = await loadTracker();
  const existingMap = new Map(current.items.map((item) => [item.leadId, item]));
  const now = new Date().toISOString();

  const freshItems = leads.map((lead, index) => {
    const existing = existingMap.get(lead.id);
    const contactTarget = existing?.contactTarget ?? defaultContactTarget(lead);
    const contactChannel = existing?.contactChannel ?? defaultContactChannel(lead);

    return {
      leadId: lead.id,
      title: lead.title,
      company: lead.company ?? null,
      segmentId: lead.segmentId,
      segmentLabel: lead.segmentLabel,
      score: lead.score,
      priority: priorityFromScore(lead.score),
      status: existing?.status ?? "new",
      statusUpdatedAt: existing?.statusUpdatedAt ?? now,
      recommendedAction: lead.recommendedAction,
      listingUrl: lead.listingUrl,
      externalUrl: lead.externalUrl ?? null,
      sourceSite: lead.sourceSite,
      sourceLabel: lead.sourceLabel ?? null,
      pain: lead.pain ?? null,
      whyNow: lead.whyNow ?? null,
      contactHint: lead.contactHint ?? null,
      nextStep: existing?.nextStep ?? defaultNextStep(lead.recommendedAction, lead.score),
      contactTarget,
      contactChannel,
      firstSeenAt: existing?.firstSeenAt ?? now,
      lastSeenAt: now,
      rank: index + 1,
      notes: existing?.notes ?? [],
    };
  });

  const seenIds = new Set(freshItems.map((item) => item.leadId));
  const carriedItems = current.items
    .filter((item) => !seenIds.has(item.leadId) && !isBlockedLead(item))
    .map((item, index) => ({
      ...ensureTrackerContactFields(item),
      rank: freshItems.length + index + 1,
    }));

  const items = [...freshItems, ...carriedItems];

  const tracker = {
    generatedAt: now,
    sourceFile: path.relative(rootDir, leadPath),
    summary: summarize(items),
    items,
  };

  await fs.writeFile(trackerPath, `${JSON.stringify(tracker, null, 2)}\n`, "utf8");
  return tracker;
}

async function loadTracker() {
  try {
    const raw = await fs.readFile(trackerPath, "utf8");
    return JSON.parse(raw);
  } catch {
    return { items: [] };
  }
}

function priorityFromScore(score) {
  if (score >= 55) {
    return "hot";
  }
  if (score >= 35) {
    return "warm";
  }
  return "watch";
}

function defaultNextStep(action, score) {
  if (action === "today-send-message") {
    return "today-send-message";
  }
  if (action === "today-manual-check") {
    return score >= 35 ? "today-check-company-and-send" : "queue-after-check";
  }
  return "hold";
}

function defaultContactTarget(lead) {
  return lead.externalUrl ?? lead.listingUrl ?? null;
}

function defaultContactChannel(lead) {
  if (lead.externalUrl) {
    return "external-job-post";
  }
  if (lead.listingUrl) {
    return lead.sourceSite ?? "source-listing";
  }
  return null;
}

function primaryContactUrl(lead) {
  return lead.contactTarget ?? lead.externalUrl ?? lead.listingUrl ?? null;
}

function ensureTrackerContactFields(item) {
  return {
    ...item,
    contactTarget: item.contactTarget ?? primaryContactUrl(item),
    contactChannel:
      item.contactChannel ??
      (item.externalUrl ? "external-job-post" : item.listingUrl ? item.sourceSite ?? "source-listing" : null),
  };
}

function appendLeadLinkLines(lines, lead) {
  const contactUrl = primaryContactUrl(lead);

  if (contactUrl) {
    lines.push(`- 联系入口: ${contactUrl}`);
  }

  if (lead.externalUrl && lead.listingUrl && lead.externalUrl !== lead.listingUrl) {
    lines.push(`- 聚合页: ${lead.listingUrl}`);
  }

  if (!lead.externalUrl) {
    lines.push("- 直达联系方式: 当前源里未抓到，先打开来源页，再按“联系路径”搜人。");
  }
}

function summarize(items) {
  const counts = {
    total: items.length,
    hot: 0,
    warm: 0,
    watch: 0,
    new: 0,
    contacted: 0,
    replied: 0,
    negotiating: 0,
    won: 0,
    lost: 0,
  };

  for (const item of items) {
    if (item.priority in counts) {
      counts[item.priority] += 1;
    }
    if (item.status in counts) {
      counts[item.status] += 1;
    }
  }

  return counts;
}

async function writeOutreach(leads, tracker, generatedAt, dateStamp) {
  const itemsById = new Map(leads.map((lead) => [lead.id, lead]));
  const selected = tracker.items
    .filter(
      (item) =>
        item.status === "new" && item.recommendedAction === "today-send-message",
    )
    .slice(0, profile.dailyRules.freshOutreachTarget)
    .map((item) => itemsById.get(item.leadId))
    .filter(Boolean);

  const lines = [];
  lines.push("# 今日私聊草稿");
  lines.push("");
  lines.push(`Generated at: \`${generatedAt}\``);
  lines.push(`Offer: ${profile.offer.name}`);
  lines.push("");

  if (selected.length === 0) {
    lines.push("今天没有新的高优先线索，优先做手动补充和已联系对象跟进。");
  }

  for (const lead of selected) {
    lines.push(`## ${lead.company ?? "未知公司"} / ${lead.segmentLabel}`);
    lines.push("");
    lines.push(`- 编号: ${lead.id}`);
    lines.push(`- 标题: ${lead.title}`);
    lines.push(`- 分数: ${lead.score}`);
    lines.push(`- 为什么现在联系: ${lead.whyNow}`);
    lines.push(`- 去哪里找人: ${lead.contactHint}`);
    appendLeadLinkLines(lines, lead);
    lines.push("");
    lines.push("```text");
    lines.push(buildFirstTouch(lead));
    lines.push("```");
    lines.push("");
    lines.push("如果对方回复“可以看看”，继续发：");
    lines.push("");
    lines.push("```text");
    lines.push(buildInterestedReply(lead));
    lines.push("```");
    lines.push("");
  }

  const outPath = path.join(outreachDir, `${dateStamp}-outreach.md`);
  await fs.writeFile(outPath, `${lines.join("\n")}\n`, "utf8");
  return outPath;
}

function buildFirstTouch(lead) {
  return [
    `你好，我这周在做一个“${profile.offer.name}”试跑版，适合盯${lead.pain}。`,
    lead.valueLine,
    `如果你最近正好要盯这类信息，我可以先帮你搭一个低价试跑版，先盯 5-10 个目标，3 天就能跑出结果。`,
  ].join("\n");
}

function buildInterestedReply(lead) {
  const trialPackage = profile.offer.packages.find((item) => item.id === "trial");

  return [
    `可以，我先按试跑版给你做。费用 ${trialPackage.price}，先付 ${trialPackage.deposit} 开始。`,
    `你把最想盯的 5-10 个目标发我，我今晚先给你列监控方案。`,
    `这版会先覆盖 ${lead.pain}，跑通后你再决定要不要升级长期版。`,
  ].join("\n");
}

async function writeDailyReport(leads, tracker, generatedAt, dateStamp, sourceCount) {
  const topLeads = leads.slice(0, profile.dailyRules.topLeadCount);
  const followUps = tracker.items.filter((item) => item.status === "contacted").slice(0, 5);
  const carryoverItems = tracker.items.slice(leads.length);
  const carryoverCount = Math.max(0, tracker.items.length - leads.length);

  const lines = [];
  lines.push("# 今日进账动作");
  lines.push("");
  lines.push(`Generated at: \`${generatedAt}\``);
  lines.push("");
  lines.push("## 今日数据");
  lines.push("");
  lines.push(
    `- 自动源抓取: remote-info ${sourceCount.remoteInfo} 条 / remote-china ${sourceCount.remoteChina} 条`,
  );
  lines.push(`- 今日筛出候选: ${leads.length} 条`);
  lines.push(`- 历史延续待跟进: ${carryoverCount} 条`);
  lines.push("");
  lines.push("## 今天只做这 3 件事");
  lines.push("");
  for (const action of profile.dailyRules.userActions) {
    lines.push(`- ${action}`);
  }
  lines.push("");
  lines.push("## 固定产品");
  lines.push("");
  lines.push(`- ${profile.offer.oneLiner}`);
  lines.push(`- ${profile.offer.promise}`);
  lines.push(`- ${profile.offer.trustLine}`);
  lines.push("");
  lines.push("## 自动筛出的优先线索");
  lines.push("");

  if (topLeads.length === 0) {
    lines.push("- 今天自动抓取里没有足够强的公开线索，优先执行手动渠道补充。");
  }

  for (const lead of topLeads) {
    lines.push(`### ${lead.company ?? "未知公司"} / ${lead.segmentLabel}`);
    lines.push("");
    lines.push(`- 编号: ${lead.id}`);
    lines.push(`- 标题: ${lead.title}`);
    lines.push(`- 分数: ${lead.score}`);
    lines.push(`- 建议动作: ${actionLabel(lead.recommendedAction)}`);
    lines.push(`- 为什么现在联系: ${lead.whyNow}`);
    lines.push(`- 联系路径: ${lead.contactHint}`);
    lines.push(`- 价值主张: ${lead.valueLine}`);
    appendLeadLinkLines(lines, lead);
    lines.push("");
  }

  lines.push("## 历史延续待跟进清单");
  lines.push("");
  if (carryoverItems.length === 0) {
    lines.push("- 当前没有历史延续项。");
  } else {
    for (const item of carryoverItems) {
      const contactUrl = primaryContactUrl(item) ?? "暂无";
      const sourceUrl =
        item.externalUrl && item.listingUrl && item.externalUrl !== item.listingUrl
          ? ` | 聚合页: ${item.listingUrl}`
          : "";
      lines.push(
        `- ${String(item.rank).padStart(2, "0")} | ${item.leadId} | ${item.company ?? "未知公司"} | ${item.title} | 入口: ${contactUrl}${sourceUrl}`,
      );
    }
  }

  lines.push("");
  lines.push("## 手动渠道补充");
  lines.push("");
  for (const source of profile.manualSources) {
    lines.push(`### ${source.channel}`);
    lines.push("");
    lines.push(`- 目标人: ${source.target}`);
    lines.push(`- 搜索词: ${source.searchTerms.join(" / ")}`);
    lines.push(`- 动作: ${source.action}`);
    lines.push("");
  }

  lines.push("## 已联系对象跟进");
  lines.push("");
  if (followUps.length === 0) {
    lines.push("- 目前还没有需要跟进的已联系对象。");
  } else {
    for (const item of followUps) {
      lines.push(`- ${item.company ?? "未知公司"} / ${item.segmentLabel} / 下一步: ${item.nextStep}`);
    }
  }

  lines.push("");
  lines.push("## 报价规则");
  lines.push("");
  for (const pkg of profile.offer.packages) {
    lines.push(`- ${pkg.label}: ${pkg.price} | ${pkg.scope} | ${pkg.deliverable}`);
  }

  const outPath = path.join(reportsDir, `${dateStamp}-daily.md`);
  await fs.writeFile(outPath, `${lines.join("\n")}\n`, "utf8");
  return outPath;
}

function actionLabel(action) {
  if (action === "today-send-message") {
    return "现在就发私聊";
  }
  if (action === "today-manual-check") {
    return "先搜公司和岗位，再决定是否发";
  }
  if (action === "queue") {
    return "先放队列";
  }
  return "跳过";
}

async function fetchRemoteInfoLeads(limit) {
  const homeHtml = await fetchText("https://remote-info.cn/");
  const leads = parseRemoteInfoCards(homeHtml).slice(0, limit);

  return mapLimit(leads, 2, async (lead) => {
    try {
      const detailHtml = await fetchText(lead.listingUrl);
      const externalUrl = firstMatch(detailHtml, /class="object-url"[^>]*href="([^"]+)"/i);
      const company =
        firstMatch(
          detailHtml,
          /<a href="\/teams\/\d+"[^>]*class="[^"]*stretched-link[^"]*"[^>]*>([^<]+)<\/a>/i,
        ) ?? lead.company;
      const sourceLabel =
        firstMatch(detailHtml, /class="object-source">([^<]+)<\/span>/i) ??
        lead.sourceLabel;

      return {
        ...lead,
        company,
        sourceLabel,
        externalUrl: externalUrl ? absolutize(lead.listingUrl, externalUrl) : null,
      };
    } catch (error) {
      return {
        ...lead,
        enrichError: error.message,
      };
    }
  });
}

function parseRemoteInfoCards(html) {
  const matches = html.matchAll(
    /<div class="card card-link">[\s\S]*?<h5 class="card-title">([\s\S]*?)<\/h5>[\s\S]*?<a href="([^"]+)" class="stretched-link[^"]*">[\s\S]*?<small[^>]*>\s*([^<]+)<\/small>[\s\S]*?<small[^>]*>\s*([^<]+)<\/small>[\s\S]*?<\/a>[\s\S]*?<p class="card-text">([\s\S]*?)<\/p>/gi,
  );

  return Array.from(matches, (match) => ({
    id: `remote-info-${slug(match[2])}`,
    sourceSite: "remote-info.cn",
    listingUrl: absolutize("https://remote-info.cn/", match[2]),
    externalUrl: null,
    title: cleanText(match[1]),
    company: null,
    sourceLabel: cleanText(match[4]).replace(/^(来源|source)\s*[:：]?\s*/i, ""),
    postedAt: null,
    postedText: cleanText(match[3]).replace(/^(发布|posted)\s*[:：]?\s*/i, ""),
    summary: cleanText(match[5]),
    labels: [],
  }));
}

async function fetchRemoteChinaLeads(limit, days) {
  const homeHtml = await fetchText("https://remote-china.top/");
  const dates = Array.from(
    new Set(
      Array.from(
        homeHtml.matchAll(/\/jobs\/calendar\?date=(\d{4}-\d{2}-\d{2})/g),
        (match) => match[1],
      ),
    ),
  ).slice(0, days);

  const pageResults = await mapLimit(dates, 2, async (date) => {
    const html = await fetchText(`https://remote-china.top/jobs/calendar?date=${date}`);
    return parseRemoteChinaCalendar(html);
  });

  const leads = pageResults.flat().slice(0, limit);

  return mapLimit(leads, 1, async (lead) => {
    try {
      const detailHtml = await fetchText(lead.listingUrl);
      const externalUrl = firstMatch(
        detailHtml,
        /<a href="([^"]+)" target="_blank" rel="noopener noreferrer" class="btn btn-primary btn-sm">/i,
      );
      const labels = Array.from(
        detailHtml.matchAll(/class="job-label">([^<]+)<\/a>/gi),
        (match) => cleanText(match[1]),
      );

      return {
        ...lead,
        externalUrl: externalUrl ? absolutize(lead.listingUrl, externalUrl) : null,
        labels,
      };
    } catch (error) {
      return {
        ...lead,
        enrichError: error.message,
      };
    }
  });
}

function parseRemoteChinaCalendar(html) {
  const matches = html.matchAll(
    /<a href="([^"]+)" class="job-item">[\s\S]*?<h3 class="job-title">([\s\S]*?)<\/h3>[\s\S]*?<time datetime="([^"]+)">[\s\S]*?<\/time>[\s\S]*?<p class="job-description">([\s\S]*?)<\/p>[\s\S]*?<span class="job-team-name">([\s\S]*?)<\/span>[\s\S]*?<\/a>/gi,
  );

  return Array.from(matches, (match) => ({
    id: `remote-china-${slug(match[1])}`,
    sourceSite: "remote-china.top",
    listingUrl: absolutize("https://remote-china.top/", match[1]),
    externalUrl: null,
    title: cleanText(match[2]),
    company: cleanText(match[5]),
    sourceLabel: "remote-china",
    postedAt: match[3],
    postedText: match[3].slice(0, 10),
    summary: cleanText(match[4]),
    labels: [],
  }));
}

function dedupeLeads(leads) {
  const seen = new Set();
  const result = [];

  for (const lead of leads) {
    const key = `${normalize(lead.title)}|${normalize(lead.company)}|${normalize(lead.summary)}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(lead);
  }

  return result;
}

function filterBlockedLeads(leads) {
  return leads.filter((lead) => !isBlockedLead(lead));
}

function isBlockedLead(lead) {
  const sourceLabel = normalize(lead.sourceLabel);
  if (BLOCKED_SOURCE_TOKENS.some((token) => sourceLabel.includes(token))) {
    return true;
  }

  if (!lead.externalUrl) {
    return false;
  }

  try {
    const host = new URL(lead.externalUrl).hostname.toLowerCase();
    return BLOCKED_EXTERNAL_HOSTS.has(host);
  } catch {
    return false;
  }
}

function countHits(haystack, words) {
  return words.reduce(
    (count, word) => count + (haystack.includes(String(word).toLowerCase()) ? 1 : 0),
    0,
  );
}

function cleanText(text) {
  return decodeHtml(stripHtml(text)).replace(/\s+/g, " ").trim();
}

function stripHtml(text) {
  return text.replace(/<[^>]*>/g, " ");
}

function decodeHtml(text) {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">");
}

function firstMatch(text, pattern) {
  const match = text.match(pattern);
  return match ? cleanText(match[1]) : null;
}

function normalize(text) {
  return String(text ?? "").toLowerCase().replace(/\s+/g, " ").trim();
}

function slug(text) {
  return String(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function compareDatesDesc(a, b) {
  if (!a && !b) {
    return 0;
  }
  if (!a) {
    return 1;
  }
  if (!b) {
    return -1;
  }
  return new Date(b).getTime() - new Date(a).getTime();
}

function absolutize(baseUrl, href) {
  return new URL(href, baseUrl).toString();
}

async function fetchText(url, attempt = 1) {
  const maxAttempts = 3;

  try {
    const response = await fetch(url, {
      headers: {
        "user-agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0 Safari/537.36",
        "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
      },
      redirect: "follow",
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    return await response.text();
  } catch (error) {
    if (attempt >= maxAttempts) {
      throw new Error(`Failed to fetch ${url}: ${error.message}`);
    }
    await sleep(1500 * attempt);
    return fetchText(url, attempt + 1);
  }
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function runWorker() {
    while (nextIndex < items.length) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      results[currentIndex] = await worker(items[currentIndex], currentIndex);
      await sleep(500);
    }
  }

  const workers = Array.from({ length: Math.min(limit, items.length) }, () => runWorker());
  await Promise.all(workers);
  return results;
}

function chinaDateString() {
  return new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

await main();
