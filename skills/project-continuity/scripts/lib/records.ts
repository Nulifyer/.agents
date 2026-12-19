// The record format: templates, required sections, scaffold text, and limits. `init` writes these
// templates and `validate` checks against the same values, so the two cannot drift apart.

export type RecordSpec = {
	readonly template: string;
	/** Sections every copy must keep. */
	readonly sections: readonly string[];
	/** Template text that must be replaced before the record counts as filled. */
	readonly placeholders: readonly string[];
	/** Review threshold in estimated tokens, about 25 per wrapped line. */
	readonly limit: number;
};

const README = `# Project records

These files hold this project's agreed goal, decisions, status, and checks. Git tracks them, and git history holds the past.

Read in this order, and stop once you have what the work needs:

1. \`PLAN.md\`: goal, scope, boundaries, and phases.
2. \`DECISIONS.md\`: choices later work must keep, and choices already rejected.
3. \`STATUS.md\`: verified state, active tasks, and the next action.
4. \`TESTING.md\`: how to prove a change works.
5. \`UPKEEP.md\`, when present: borrowed or pinned items to check upstream.
6. Only the ledgers in \`work/\` for your task.

Before changing an area, search these files for it, for example \`grep -ri sqlite .agents\`.

## Maintenance rules

- Each fact lives in one file. A project file names a task in one line and links its ledger in \`work/\`; the ledger holds the task's goal, checks, state, and local decisions. With ledgers, \`STATUS.md\` lists them under \`## Active tasks\`, one line each: link, owner, status.
- Edit in place: replace stale lines, and never add a section per date, session, or release.
- One line per decision: \`- YYYY-MM-DD-slug: choice; reason (rejected: X). Evidence: commit or path. Revisit when: condition.\` The rejected and revisit parts are optional. Move a replaced decision to Superseded decisions as one line instead of deleting it.
- Exact results go in evidence files under \`work/<task>/\`, not in these files.
- Keep user-added sections.
- Commit, merge, or push only when the user asked for it.
`;

const PLAN = `# Plan

## Goal
Describe the durable end state and who it serves. Record the user's ask and its source, and keep assumptions apart from confirmed requirements.

## Success conditions
- [ ] Add observable completion conditions.

## Scope
In: Define included work.
Out: Define explicit exclusions.

## Product boundaries
Record platform, compatibility, and feature boundaries, or write "None beyond Scope."

## Architecture boundaries
Record ownership, interface, security, performance, and deployment constraints, or write "None beyond Scope."

## Phases
1. Define the first milestone and the evidence that closes it.

## Open planning questions
- None.
`;

const DECISIONS = `# Decisions

## Binding decisions
- Add each choice later work must keep, one line each as README.md shows.

## Open decisions
- None.

## Superseded decisions
- None.
`;

const STATUS = `# Status

## Project state
Summarize the current phase and verified capability.

## Current batch
Name the result being built now, or write "None."

## In progress
- Record work underway with its owner and prerequisites, or write "None."

## Next action
State one concrete action the next agent can start.

## Blockers
- None known.

## Verification
- Name the checks that pass now and the revision they passed at.
`;

const TESTING = `# Testing

## Evidence standard
Define what each kind of check proves and does not prove, and what closes a milestone.

## Fast checks
\`\`\`text
Add the smallest useful development commands.
\`\`\`

## Full checks
\`\`\`text
Add milestone or release commands.
\`\`\`

## Environment
- Record required tools, services, fixtures, and platform constraints.

## Known gaps
- Record behavior the checks do not cover yet.
`;

export const PROJECT_RECORDS: Readonly<Record<string, RecordSpec>> = {
	"README.md": {
		template: README,
		sections: ["Maintenance rules"],
		placeholders: [],
		limit: 2000,
	},
	"PLAN.md": {
		template: PLAN,
		sections: [
			"Goal",
			"Success conditions",
			"Scope",
			"Product boundaries",
			"Architecture boundaries",
			"Phases",
			"Open planning questions",
		],
		placeholders: [
			"Describe the durable end state",
			"Add observable completion conditions.",
			"Define included work.",
			"Define explicit exclusions.",
			"Record platform, compatibility, and feature boundaries",
			"Record ownership, interface, security",
			"Define the first milestone",
		],
		limit: 5000,
	},
	"DECISIONS.md": {
		template: DECISIONS,
		sections: ["Binding decisions", "Open decisions", "Superseded decisions"],
		placeholders: ["Add each choice later work must keep"],
		limit: 5000,
	},
	"STATUS.md": {
		template: STATUS,
		sections: ["Project state", "Next action", "Blockers", "Verification"],
		placeholders: [
			"Summarize the current phase and verified",
			"Name the result being built now",
			"Record work underway with its owner",
			"State one concrete action the next agent can start.",
			"Name the checks that pass now",
		],
		limit: 2500,
	},
	"TESTING.md": {
		template: TESTING,
		sections: [
			"Evidence standard",
			"Fast checks",
			"Full checks",
			"Environment",
			"Known gaps",
		],
		placeholders: [
			"Define what each kind of check proves",
			"Add the smallest useful development commands.",
			"Add milestone or release commands.",
			"Record required tools, services, fixtures",
			"Record behavior the checks do not cover yet.",
		],
		limit: 3500,
	},
};

/** The root AGENTS.md section that lets a model without the skill find the records. */
export const POINTER_SECTION = `## Project records

This project keeps its plan, decisions, status, and task ledgers in \`.agents/\`. Before substantial work, read \`.agents/README.md\` when it exists and the ledgers in \`.agents/work/\` for your task. Before changing an area, search \`.agents/\` for it. Check \`.agents/UPKEEP.md\`, when present, before a release and before changing a path it lists. Keep these records current as \`.agents/README.md\` describes.
`;

/** A mention of the repository's own `.agents/` folder, not a path such as `~/.agents/skills`. */
export const POINTER = /(?<![\w~/.-])\.agents\//;

export const LEDGER_STATUSES = ["active", "blocked", "complete", "dropped"];
export const LEDGER_LIMIT = 4000;

/** Active tasks entries longer than this are probably copying the ledger. */
export const ACTIVE_TASK_ENTRY_LIMIT = 60;

export const DECISION_ID = /^\d{4}-\d{2}-\d{2}-[a-z0-9]+(?:-[a-z0-9]+)*\b/;

export const UPKEEP_COLUMNS = [
	"Item",
	"Path",
	"Version",
	"Checked",
	"Check for new",
	"Note",
];
/** Columns that every row fills; Path and Note may be empty. */
export const UPKEEP_REQUIRED = ["Item", "Version", "Checked", "Check for new"];
/** The layout before Path was added. */
export const LEGACY_UPKEEP_COLUMNS = [
	"Item",
	"Version",
	"Checked",
	"Check for new",
	"Note",
];
export const UPKEEP_LIMIT = 1500;
export const UPKEEP_STALE_DAYS = 90;
