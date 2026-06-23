// Linear extension — lets the agent read/write Linear issues via the GraphQL API.
// Set LINEAR_API_KEY (Personal API key from Linear > Settings > Security & access).
// ponytail: no SDK dep, raw fetch + GraphQL. Add @linear/sdk if pagination/caching matters.

import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const ENDPOINT = "https://api.linear.app/graphql";

type LinearNode = Record<string, unknown>;
type LinearResponse = {
  data?: Record<string, unknown>;
  errors?: Array<{ message: string }>;
};

function apiKey(): string | undefined {
  return process.env.LINEAR_API_KEY;
}

async function linearRequest(
  query: string,
  variables: Record<string, unknown> = {},
  signal?: AbortSignal,
): Promise<LinearResponse> {
  const key = apiKey();
  if (!key) {
    throw new Error(
      "LINEAR_API_KEY env var is not set. Create a Personal API key in Linear > Settings > Security & access and export it.",
    );
  }
  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: key },
    body: JSON.stringify({ query, variables }),
    signal,
  });
  if (!res.ok) {
    throw new Error(
      `Linear API HTTP ${res.status}: ${await res.text().catch(() => res.statusText)}`,
    );
  }
  const json = (await res.json()) as LinearResponse;
  if (json.errors?.length) {
    throw new Error(
      `Linear API error: ${json.errors.map((e) => e.message).join("; ")}`,
    );
  }
  return json;
}

// Parse "ENG-123" -> { teamKey: "ENG", number: 123 }
function parseIdentifier(identifier: string): {
  teamKey: string;
  number: number;
} {
  const m = identifier.trim().match(/^([A-Za-z][A-Za-z0-9]*)-(\d+)$/);
  if (!m)
    throw new Error(
      `Invalid Linear identifier "${identifier}". Expected format like "ENG-123".`,
    );
  return { teamKey: m[1].toUpperCase(), number: Number(m[2]) };
}

const PRIORITY_LABELS: Record<number, string> = {
  0: "No priority",
  1: "Urgent",
  2: "High",
  3: "Medium",
  4: "Low",
};

function priorityLabel(p: unknown): string {
  return PRIORITY_LABELS[Number(p)] ?? String(p);
}

const ISSUE_FIELDS =
  "id identifier title url priority state { name type } assignee { name } team { key name }";

// --- tools -----------------------------------------------------------------

export default function (pi: ExtensionAPI): void {
  pi.registerTool({
    name: "linear_list_issues",
    label: "Linear: List Issues",
    description:
      "List Linear issues. By default returns issues assigned to the current user. Pass teamKey to list a team's issues instead. Returns identifier, title, state, priority, assignee, and url.",
    promptSnippet: "List Linear issues (assigned to me or by team)",
    promptGuidelines: [
      "Use linear_list_issues when the user asks about their Linear issues or a team's backlog. Default shows issues assigned to them.",
    ],
    parameters: Type.Object({
      assignedToMe: Type.Optional(
        Type.Boolean({
          description:
            "If true (default), list issues assigned to the current user.",
        }),
      ),
      teamKey: Type.Optional(
        Type.String({
          description: 'Team key, e.g. "ENG". Used when assignedToMe is false.',
        }),
      ),
      limit: Type.Optional(
        Type.Number({
          description: "Max issues to return (default 25, max 50).",
        }),
      ),
    }),
    async execute(_id, params, signal) {
      const limit = Math.min(Math.max(params.limit ?? 25, 1), 50);
      const assignedToMe = params.assignedToMe ?? true;

      if (assignedToMe) {
        const r = await linearRequest(
          `query($limit:Int!){ viewer { assignedIssues(first:$limit){ nodes{ ${ISSUE_FIELDS} } } } }`,
          { limit },
          signal,
        );
        const nodes = (
          (r.data?.viewer as LinearNode)?.assignedIssues as LinearNode
        )?.nodes as LinearNode[] | undefined;
        return {
          content: [{ type: "text", text: formatIssueList(nodes) }],
          details: {},
        };
      }

      if (!params.teamKey) {
        return {
          content: [
            {
              type: "text",
              text: 'Provide teamKey (e.g. "ENG") when assignedToMe is false.',
            },
          ],
          details: {},
        };
      }
      const r = await linearRequest(
        `query($key:String!,$limit:Int!){ teams(filter:{key:{eq:$key}}){ nodes{ issues(first:$limit){ nodes{ ${ISSUE_FIELDS} } } } } }`,
        { key: params.teamKey.toUpperCase(), limit },
        signal,
      );
      const team = ((r.data?.teams as LinearNode[])?.[0] ?? {}) as LinearNode;
      const nodes = (team.issues as LinearNode)?.nodes as
        | LinearNode[]
        | undefined;
      return {
        content: [{ type: "text", text: formatIssueList(nodes) }],
        details: {},
      };
    },
  });

  pi.registerTool({
    name: "linear_get_issue",
    label: "Linear: Get Issue",
    description:
      'Fetch a single Linear issue by its identifier (e.g. "ENG-123"), including description, state, assignee, priority, and url.',
    promptSnippet: "Get full details of one Linear issue",
    promptGuidelines: [
      "Use linear_get_issue when the user references a specific Linear issue by identifier like ENG-123.",
    ],
    parameters: Type.Object({
      identifier: Type.String({
        description: 'Linear issue identifier, e.g. "ENG-123".',
      }),
    }),
    async execute(_id, params, signal) {
      const { teamKey, number } = parseIdentifier(params.identifier);
      const r = await linearRequest(
        `query($key:String!,$num:Int!){ issues(filter:{team:{key:{eq:$key}},number:{eq:$num}}){ nodes{ ${ISSUE_FIELDS} description createdAt } } }`,
        { key: teamKey, num: number },
        signal,
      );
      const issue = (
        (r.data?.issues as LinearNode)?.nodes as LinearNode[]
      )?.[0];
      if (!issue)
        return {
          content: [
            { type: "text", text: `Issue ${params.identifier} not found.` },
          ],
          details: {},
        };
      const text = [
        `# ${issue.identifier}: ${issue.title}`,
        `State: ${(issue.state as LinearNode)?.name ?? "?"}  •  Priority: ${priorityLabel(issue.priority)}`,
        `Assignee: ${(issue.assignee as LinearNode)?.name ?? "Unassigned"}  •  Team: ${(issue.team as LinearNode)?.name ?? "?"}`,
        `URL: ${issue.url}`,
        ``,
        `${(issue.description as string) ?? "(no description)"}`,
      ].join("\n");
      return { content: [{ type: "text", text }], details: {} };
    },
  });

  pi.registerTool({
    name: "linear_comment",
    label: "Linear: Add Comment",
    description:
      'Add a comment to a Linear issue by identifier (e.g. "ENG-123").',
    promptSnippet: "Comment on a Linear issue",
    promptGuidelines: [
      "Use linear_comment when the user asks to add a note or comment to a Linear issue.",
    ],
    parameters: Type.Object({
      identifier: Type.String({
        description: 'Linear issue identifier, e.g. "ENG-123".',
      }),
      body: Type.String({ description: "Comment body (markdown supported)." }),
    }),
    async execute(_id, params, signal) {
      const issue = await resolveIssue(params.identifier, signal);
      await linearRequest(
        `mutation($input:CommentCreateInput!){ commentCreate(input:$input){ success } }`,
        { input: { issueId: issue.id, body: params.body } },
        signal,
      );
      return {
        content: [
          { type: "text", text: `Comment added to ${params.identifier}.` },
        ],
        details: {},
      };
    },
  });

  // ponytail: read-only + comment only for now. Re-add create/update tools when writes are wanted.

  // --- /linear command: glance at assigned issues -------------------------

  pi.registerCommand("linear", {
    description: "Show your assigned Linear issues",
    handler: async (_args, ctx) => {
      if (!apiKey()) {
        ctx.ui.notify("LINEAR_API_KEY not set", "error");
        return;
      }
      try {
        const r = await linearRequest(
          `query{ viewer { assignedIssues(first:25){ nodes{ identifier title state{name} url } } } }`,
        );
        const nodes = (
          (r.data?.viewer as LinearNode)?.assignedIssues as LinearNode
        )?.nodes as LinearNode[] | undefined;
        if (!nodes || nodes.length === 0) {
          ctx.ui.notify("No Linear issues assigned to you 🎉", "info");
          return;
        }
        const lines = nodes.map(
          (n) =>
            `${n.identifier} [${(n.state as LinearNode)?.name ?? "?"}] ${n.title}`,
        );
        ctx.ui.setWidget("linear", [
          `Linear — ${nodes.length} assigned`,
          ...lines.slice(0, 12),
          ...(nodes.length > 12 ? [`… ${nodes.length - 12} more`] : []),
        ]);
        ctx.ui.notify(
          `Loaded ${nodes.length} Linear issues (widget above editor)`,
          "info",
        );
      } catch (e) {
        ctx.ui.notify(`Linear: ${(e as Error).message}`, "error");
      }
    },
  });
}

// --- helpers ---------------------------------------------------------------

async function resolveIssue(
  identifier: string,
  signal?: AbortSignal,
): Promise<{ id: string; teamKey: string }> {
  const { teamKey, number } = parseIdentifier(identifier);
  const r = await linearRequest(
    `query($key:String!,$num:Int!){ issues(filter:{team:{key:{eq:$key}},number:{eq:$num}}){ nodes{ id } } }`,
    { key: teamKey, num: number },
    signal,
  );
  const issue = ((r.data?.issues as LinearNode)?.nodes as LinearNode[])?.[0];
  if (!issue) throw new Error(`Linear issue ${identifier} not found.`);
  return { id: issue.id as string, teamKey };
}

function formatIssueList(nodes: LinearNode[] | undefined): string {
  if (!nodes || nodes.length === 0) return "No issues found.";
  const rows = nodes.map((n) => {
    const state = (n.state as LinearNode)?.name ?? "?";
    return `${n.identifier} [${state}] (P:${priorityLabel(n.priority)}) ${n.title}\n  ${n.url}`;
  });
  return `${nodes.length} issue(s):\n\n${rows.join("\n\n")}`;
}

// ponytail: one runnable check for the parser, no framework. Run: LINEAR_SELFTEST=1 with jiti.
function selfTest(): void {
  const assert = (cond: boolean, msg: string) => {
    if (!cond) throw new Error(`selfTest: ${msg}`);
  };
  assert(parseIdentifier("eng-123").teamKey === "ENG", "teamKey uppercased");
  assert(parseIdentifier("ENG-123").number === 123, "number parsed");
  let threw = false;
  try {
    parseIdentifier("123");
  } catch {
    threw = true;
  }
  assert(threw, "bad identifier throws");
  assert(priorityLabel(2) === "High", "priority label");
  assert(formatIssueList([]) === "No issues found.", "empty list");
  console.log("linear selfTest: OK");
}

if (process.env.LINEAR_SELFTEST) selfTest();
