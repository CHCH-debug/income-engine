# Income Engine

Local-first buyer-lead pipeline for one narrow service offer: `信息监控雷达代搭`.

This public repo is the cleaned portfolio version:

- live lead files, tracker history, outreach logs, and reports are excluded
- runtime config falls back to `config/profile.example.json`
- sample lead data lives in [`examples/`](./examples) so the structure is inspectable without exposing private runs

See also: [`PLAYBOOK.md`](./PLAYBOOK.md)

## What It Does

The goal is not to build a generic freelancing system. The goal is to reduce the work to:

1. generate likely buyer leads from public signals
2. prepare first-touch outreach and daily action briefs
3. track replies and deal stages
4. leave only the account-risk actions to the human

Current pipeline capabilities:

- pulls public buyer-signal leads from `remote-info.cn` and `remote-china.top`
- scores leads against four customer segments
- writes a persistent client tracker
- generates first-touch outreach drafts
- generates a daily action brief with manual sweep instructions

## Customer Segments

- 电商 / 品牌操盘手
- 招聘负责人 / 小猎头 / 创始人助理
- 招投标 / 工程 / 系统集成类商务
- 本地生活商家老板 / 店长 / 运营

## Quick Start

```powershell
git clone <your-repo-url>
cd income-engine
```

Use the example config as-is, or copy it into a private runtime config:

```powershell
Copy-Item config\\profile.example.json config\\profile.json
```

## Commands

Run the daily pipeline:

```powershell
npm run daily
```

Update a lead after contact or reply:

```powershell
npm run update-status -- --lead <leadId> --status contacted --note "Sent first message"
```

## Output

- lead data: `data/YYYY-MM-DD-client-leads.json`
- tracker: `tracker/client-tracker.json`
- outreach drafts: `outreach/YYYY-MM-DD-outreach.md`
- daily brief: `reports/YYYY-MM-DD-daily.md`

Those runtime folders are intentionally git-ignored in the public repo.

## Boundaries

- no login automation against restricted platforms
- no auto-send of private messages
- no claim that delivery is fully autonomous
- human still handles sending, payments, and risky account actions
