import { db } from "./db";

// Operator CLI only; never exposed through the application or Next.js.
async function reportUsage() {
  const days = Number(process.argv[2] ?? "7");
  if (!Number.isSafeInteger(days) || days < 1 || days > 30) {
    console.error("Usage: pnpm exec tsx apps/api/src/usage-report.ts [1–30 days]");
    process.exitCode = 2;
    return;
  }
  const results = await db.query(
    `
    SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
      stage, provider, model_id, price_revision, count(*)::text AS steps,
      count(*) FILTER (WHERE status = 'FAILED')::text AS failed_steps,
      sum(input_tokens)::text AS known_input_tokens,
      sum(output_tokens)::text AS known_output_tokens,
      sum(cached_input_tokens)::text AS known_cached_input_tokens,
      count(*) FILTER (WHERE cost_usd IS NULL)::text AS steps_unknown_cost,
      sum(cost_usd) FILTER (WHERE cost_kind = 'ESTIMATED')::text AS estimated_cost_usd,
      sum(cost_usd) FILTER (WHERE cost_kind = 'ACTUAL')::text AS actual_cost_usd
    FROM ai_steps
    WHERE created_at > clock_timestamp() - $1::integer * interval '1 day'
    GROUP BY 1,stage,provider,model_id,price_revision
    ORDER BY day DESC,stage,provider,model_id
  `,
    [days],
  );
  for (const result of results.rows) console.log(JSON.stringify(result));
}

void reportUsage()
  .catch(() => {
    console.error(JSON.stringify({ event: "usage_report_failed" }));
    process.exitCode = 1;
  })
  .finally(() => db.end());
