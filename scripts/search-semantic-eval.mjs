const baseUrl = process.env.SEARCH_EVAL_BASE_URL ?? "http://localhost:3000";

const cases = [
  {
    query: "reduce law enforcement budget and reinvest in Black residents",
    expect: (body) => body.results[0]?.fileNumber === "200643",
  },
  {
    query: "remote controlled machines authorized to kill suspects",
    expect: (body) => body.results.slice(0, 3).some((result) => result.fileNumber === "220641"),
  },
  {
    query: "make the main park road permanently pedestrian and bicycle only",
    expect: (body) => body.results[0]?.fileNumber === "220261",
  },
  {
    query: "establish a city committee to develop a reparations plan",
    expect: (body) => body.results[0]?.fileNumber === "201190",
  },
  {
    query: "defund the police",
    expect: (body) => body.results[0]?.fileNumber === "200643",
  },
  {
    query: "housing",
    filters: { from: "2020", to: "2020", limit: "50" },
    expect: (body) => body.results.length > 0 && body.results.every((result) => result.year === 2020),
  },
  {
    query: "police accountability",
    filters: { from: "1997", to: "1999", limit: "50" },
    expect: (body) => body.results.length > 0 && body.results.every((result) => result.year >= 1997 && result.year <= 1999),
  },
];

let failures = 0;
for (const testCase of cases) {
  const started = performance.now();
  const search = new URLSearchParams({
    q: testCase.query,
    mode: "hybrid",
    type: "legislation",
    from: "2012",
    to: "2026",
    limit: "10",
    ...testCase.filters,
  });
  const response = await fetch(`${baseUrl}/api/search?${search}`);
  const body = await response.json();
  const passed = response.ok
    && body.retrieval?.used === "hybrid"
    && body.retrieval?.semanticCoverage === 1
    && testCase.expect(body);
  const duration = Math.round(performance.now() - started);
  console.log(`${passed ? "PASS" : "FAIL"}  ${String(duration).padStart(4)} ms  ${testCase.query}`);
  if (!passed) {
    failures += 1;
    console.error(JSON.stringify({
      error: body.error,
      retrieval: body.retrieval,
      results: body.results?.slice(0, 5).map((result) => ({
        fileNumber: result.fileNumber,
        title: result.title,
        semanticScore: result.semanticScore,
      })),
    }, null, 2));
  }
}

if (failures) {
  console.error(`${failures} semantic search evaluation${failures === 1 ? "" : "s"} failed.`);
  process.exitCode = 1;
} else {
  console.log(`All ${cases.length} semantic search evaluations passed.`);
}
