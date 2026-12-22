// Link groups page: a service line is disabled only for the client group it is already linked to.
// SCRIPT goes into the page's script (no backticks or dollar-braces: it sits inside a template string); allExisting() guards the API.
const SCRIPT = [
  "function connectedSet() { var l = DATA.links.find(function (x) { return x.client.jid === selClient; }); return new Set(l ? l.lines.map(function (x) { return x.jid; }) : []); }",
  "function clientRow(g) {",
  "  var l = DATA.links.find(function (x) { return x.client.jid === g.jid; });",
  "  var n = l ? l.lines.length : 0;",
  "  return pickRow(Object.assign({}, g, { role: n ? 'client \\u00b7 ' + n + (n === 1 ? ' line' : ' lines') : g.role }), g.jid === selClient, \"chooseClient('\" + g.jid + \"')\", false);",
  "}",
  "function lineRow(g) {",
  "  if (connectedSet().has(g.jid))",
  "    return '<div class=\"pick\" style=\"opacity:.5;cursor:not-allowed\"><input type=\"checkbox\" disabled><span class=\"code\">G' + g.code + '</span><span>' + esc(g.name) + '</span><span class=\"role\"><span class=\"pill\" style=\"font-size:11px;background:#eee;color:#666\">Already connected</span></span></div>';",
  "  return pickRow(g, selLines.has(g.jid), \"toggleLine('\" + g.jid + \"')\", true);",
  "}",
  "function pruneDisabled() { connectedSet().forEach(function (j) { selLines.delete(j); }); }",
].join('\n');

// Error text if every requested pair already exists (and there is at least one pair), else null
function allExisting(plan) {
  if (!plan || !plan.add || !plan.add.length || !plan.add.every((a) => a.exists)) return null;
  return `Already connected: ${plan.add[0].client.name} → ${plan.add[0].line.name}`;
}

module.exports = { SCRIPT, allExisting };
