import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const ASSETS_DIR = resolve(REPO_ROOT, 'assets');

const USERNAME = process.env.GITHUB_USERNAME || 'richdevid';
const GRAPHQL_URL = 'https://api.github.com/graphql';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function resolveToken() {
  if (process.env.GITHUB_TOKEN && process.env.GITHUB_TOKEN.trim()) {
    return process.env.GITHUB_TOKEN.trim();
  }
  try {
    const out = execFileSync('gh', ['auth', 'token'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (out) return out;
  } catch {
    // Fall through to explicit error below.
  }
  throw new Error('Missing GITHUB_TOKEN environment variable and gh CLI token lookup failed.');
}

async function graphqlRequest(token, query, variables = {}) {
  const response = await fetch(GRAPHQL_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'User-Agent': 'richdevid-profile-telemetry',
    },
    body: JSON.stringify({ query, variables }),
  });

  if (!response.ok) {
    throw new Error(`GitHub GraphQL HTTP ${response.status}: ${response.statusText}`);
  }

  const payload = await response.json();
  if (payload.errors && payload.errors.length > 0) {
    const messages = payload.errors.map((e) => e.message).join('; ');
    throw new Error(`GitHub GraphQL error: ${messages}`);
  }
  return payload.data;
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function formatNumber(n) {
  return Number(n).toLocaleString('en-US');
}

function parseUtcDate(isoDate) {
  const [y, m, d] = isoDate.slice(0, 10).split('-').map(Number);
  return { year: y, month: m, day: d };
}

async function fetchTelemetry(token, username) {
  const baseQuery = `
    query ($login: String!) {
      user(login: $login) {
        login
        createdAt
        repositories(privacy: PUBLIC, ownerAffiliations: OWNER) {
          totalCount
        }
        contributionsCollection {
          contributionCalendar {
            totalContributions
            weeks {
              firstDay
              contributionDays {
                date
                contributionCount
              }
            }
          }
        }
      }
    }
  `;

  const baseData = await graphqlRequest(token, baseQuery, { login: username });
  const user = baseData.user;
  if (!user) {
    throw new Error(`GitHub user "${username}" not found.`);
  }

  const created = parseUtcDate(user.createdAt);
  const now = new Date();
  const currentYear = now.getUTCFullYear();

  const yearAliases = [];
  for (let y = created.year; y <= currentYear; y++) {
    yearAliases.push(
      `y${y}: contributionsCollection(from: "${y}-01-01T00:00:00Z", to: "${y}-12-31T23:59:59Z") { contributionCalendar { totalContributions } }`
    );
  }

  const allTimeQuery = `
    query ($login: String!) {
      user(login: $login) {
        ${yearAliases.join('\n        ')}
      }
    }
  `;

  const yearlyData = await graphqlRequest(token, allTimeQuery, { login: username });
  let allTimeContributions = 0;
  for (let y = created.year; y <= currentYear; y++) {
    const bucket = yearlyData.user?.[`y${y}`];
    allTimeContributions += bucket?.contributionCalendar?.totalContributions ?? 0;
  }

  const calendar = user.contributionsCollection.contributionCalendar;
  const weeks = calendar.weeks.map((w) => {
    const total = w.contributionDays.reduce((sum, day) => sum + day.contributionCount, 0);
    return {
      firstDay: w.firstDay,
      total,
      days: w.contributionDays,
    };
  });

  const activeDays12m = weeks.reduce(
    (sum, w) => sum + w.days.filter((d) => d.contributionCount > 0).length,
    0
  );

  let peakWeekIndex = 0;
  let peakWeekCount = 0;
  weeks.forEach((w, idx) => {
    if (w.total >= peakWeekCount) {
      peakWeekCount = w.total;
      peakWeekIndex = idx;
    }
  });

  const peakDate = weeks[peakWeekIndex] ? parseUtcDate(weeks[peakWeekIndex].firstDay) : created;
  const peakWeekLabel = peakWeekCount > 0 ? `${MONTHS[peakDate.month - 1]} ${peakDate.year}` : 'No activity';

  return {
    username: user.login,
    memberSinceLabel: `${MONTHS[created.month - 1]} ${created.year}`,
    publicRepos: user.repositories.totalCount,
    allTimeContributions,
    last12mContributions: calendar.totalContributions,
    activeDays12m,
    peakWeekCount,
    peakWeekIndex,
    peakWeekLabel,
    weeks,
    updatedDate: now.toISOString().slice(0, 10),
  };
}

const THEMES = {
  dark: {
    bg: '#0f1419',
    headerBg: '#131a22',
    panelBg: '#131a22',
    border: '#252e3a',
    innerBorder: '#1f2937',
    gridLine: '#232e3c',
    textPrimary: '#f1f5f9',
    textSecondary: '#94a3b8',
    textMuted: '#738297',
    accentPrimary: '#f59e0b',
    accentSecondary: '#2dd4bf',
    barZero: '#253040',
    barActive: '#2dd4bf',
    barPeak: '#f59e0b',
  },
  light: {
    bg: '#fafbfc',
    headerBg: '#f1f4f8',
    panelBg: '#f1f4f8',
    border: '#d8dee6',
    innerBorder: '#e2e8f0',
    gridLine: '#d5dde7',
    textPrimary: '#0f172a',
    textSecondary: '#475569',
    textMuted: '#5b6b80',
    accentPrimary: '#b45309',
    accentSecondary: '#0f766e',
    barZero: '#cbd5e1',
    barActive: '#0f766e',
    barPeak: '#b45309',
  },
};

function renderTelemetrySvg(stats, mode) {
  const t = THEMES[mode];
  const width = 880;
  const height = 264;

  // Chart geometry inside recessed box (x=24..856, y=132..242)
  const chartBoxX = 24;
  const chartBoxY = 132;
  const chartBoxW = 832;
  const chartBoxH = 110;

  const plotLeft = 40;
  const plotRight = 840;
  const plotTop = 166;
  const plotBottom = 216;
  const plotW = plotRight - plotLeft;
  const plotH = plotBottom - plotTop;

  const weeks = stats.weeks;
  const weekCount = Math.max(weeks.length, 1);
  const slotW = plotW / weekCount;
  const barW = Math.max(4, Math.min(10, slotW - 4.5));
  const maxVal = Math.max(stats.peakWeekCount, 1);

  const barsSvg = [];

  weeks.forEach((w, idx) => {
    const cx = plotLeft + idx * slotW + slotW / 2;
    const x = +(cx - barW / 2).toFixed(2);
    if (w.total === 0) {
      const zeroH = 3;
      const y = plotBottom - zeroH;
      barsSvg.push(
        `    <rect x="${x}" y="${y}" width="${barW.toFixed(2)}" height="${zeroH}" rx="1.2" fill="${t.barZero}" opacity="0.75"/>`
      );
      return;
    }

    const ratio = w.total / maxVal;
    const h = Math.max(6, +(ratio * plotH).toFixed(2));
    const y = +(plotBottom - h).toFixed(2);
    const fill = ratio >= 0.75 ? t.barPeak : t.barActive;
    barsSvg.push(
      `    <rect x="${x}" y="${y}" width="${barW.toFixed(2)}" height="${h}" rx="2" fill="${fill}"/>`
    );
  });

  // Month labels along bottom axis (skip partial first week if next month begins immediately)
  const monthLabelsSvg = [];
  let lastMonth = -1;
  let lastLabelX = -100;
  const firstMonth = weeks.length > 0 ? parseUtcDate(weeks[0].firstDay).month : -1;
  const secondMonth = weeks.length > 1 ? parseUtcDate(weeks[1].firstDay).month : -1;
  const skipFirstPartial = firstMonth !== secondMonth;

  weeks.forEach((w, idx) => {
    const { month } = parseUtcDate(w.firstDay);
    const x = plotLeft + idx * slotW + slotW / 2;
    if (month !== lastMonth) {
      lastMonth = month;
      if (idx === 0 && skipFirstPartial) return;
      if (x - lastLabelX >= 36 && x <= plotRight - 10) {
        lastLabelX = x;
        monthLabelsSvg.push(
          `    <text x="${x.toFixed(1)}" y="233" text-anchor="middle" class="mono" font-size="9.5" fill="${t.textMuted}">${MONTHS[month - 1]}</text>`
        );
      }
    }
  });

  const kpis = [
    {
      label: 'ALL-TIME CONTRIBUTIONS',
      value: formatNumber(stats.allTimeContributions),
      sub: `Since ${stats.memberSinceLabel}`,
      color: t.accentPrimary,
    },
    {
      label: 'LAST 12 MONTHS',
      value: formatNumber(stats.last12mContributions),
      sub: `${stats.activeDays12m} active days`,
      color: t.accentSecondary,
    },
    {
      label: 'PUBLIC REPOSITORIES',
      value: formatNumber(stats.publicRepos),
      sub: 'Public repos & research forks',
      color: t.textPrimary,
    },
    {
      label: 'PEAK WEEK (12M)',
      value: formatNumber(stats.peakWeekCount),
      sub: stats.peakWeekLabel,
      color: t.textPrimary,
    },
  ];

  const kpiWidth = 832 / 4;
  const kpiSvg = kpis
    .map((kpi, idx) => {
      const baseX = 24 + idx * kpiWidth;
      const divider =
        idx > 0
          ? `  <line x1="${baseX}" y1="54" x2="${baseX}" y2="114" stroke="${t.innerBorder}" stroke-width="1"/>\n`
          : '';
      const tx = baseX + (idx === 0 ? 4 : 18);
      return `${divider}  <text x="${tx}" y="66" class="mono" font-size="9.5" font-weight="600" fill="${t.textMuted}" letter-spacing="0.6">${escapeXml(kpi.label)}</text>
  <text x="${tx}" y="96" class="sans" font-size="25" font-weight="700" fill="${kpi.color}">${escapeXml(kpi.value)}</text>
  <text x="${tx}" y="113" class="sans" font-size="11" fill="${t.textSecondary}">${escapeXml(kpi.sub)}</text>`;
    })
    .join('\n');

  const midY = +(plotTop + plotH / 2).toFixed(1);

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="GitHub Telemetry for @${escapeXml(stats.username)}">
  <title>GitHub Telemetry - @${escapeXml(stats.username)}</title>
  <defs>
    <clipPath id="telemetryClip-${mode}">
      <rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="10"/>
    </clipPath>
    <style>
      .sans { font-family: 'Segoe UI', -apple-system, BlinkMacSystemFont, Helvetica, Arial, sans-serif; }
      .mono { font-family: ui-monospace, 'Cascadia Code', 'JetBrains Mono', 'SFMono-Regular', Consolas, monospace; }
    </style>
  </defs>

  <g clip-path="url(#telemetryClip-${mode})">
    <rect x="0" y="0" width="${width}" height="${height}" fill="${t.bg}"/>

    <!-- Top header strip -->
    <rect x="0" y="0" width="${width}" height="38" fill="${t.headerBg}"/>
    <line x1="0" y1="38" x2="${width}" y2="38" stroke="${t.border}" stroke-width="1"/>
    <rect x="24" y="15" width="7" height="7" rx="1.5" fill="${t.accentSecondary}"/>
    <text x="40" y="23" class="mono" font-size="11" font-weight="700" fill="${t.textPrimary}" letter-spacing="0.8">GITHUB TELEMETRY</text>
    <text x="178" y="23" class="mono" font-size="11" fill="${t.textMuted}">//</text>
    <text x="198" y="23" class="mono" font-size="11" font-weight="600" fill="${t.accentPrimary}" letter-spacing="0.6">@${escapeXml(stats.username.toUpperCase())}</text>
    <text x="854" y="23" text-anchor="end" class="mono" font-size="10.5" fill="${t.textMuted}" letter-spacing="0.5">UPDATED ${escapeXml(stats.updatedDate)} UTC</text>

    <!-- KPI strip -->
${kpiSvg}

    <!-- 52-week contribution cadence chart -->
    <rect x="${chartBoxX}" y="${chartBoxY}" width="${chartBoxW}" height="${chartBoxH}" rx="7" fill="${t.panelBg}" stroke="${t.border}" stroke-width="1"/>
    <text x="40" y="150" class="mono" font-size="9.5" font-weight="600" fill="${t.textMuted}" letter-spacing="0.7">52-WEEK CONTRIBUTION CADENCE</text>
    <text x="840" y="150" text-anchor="end" class="mono" font-size="9.5" font-weight="700" fill="${t.accentPrimary}">PEAK ${stats.peakWeekCount} / WK  (${escapeXml(stats.peakWeekLabel.toUpperCase())})</text>

    <!-- Reference gridlines -->
    <line x1="${plotLeft}" y1="${plotTop}" x2="${plotRight}" y2="${plotTop}" stroke="${t.gridLine}" stroke-width="1" stroke-dasharray="3 4"/>
    <line x1="${plotLeft}" y1="${midY}" x2="${plotRight}" y2="${midY}" stroke="${t.gridLine}" stroke-width="1" stroke-dasharray="3 4"/>
    <line x1="${plotLeft}" y1="${plotBottom}" x2="${plotRight}" y2="${plotBottom}" stroke="${t.border}" stroke-width="1"/>

    <!-- Weekly bars -->
${barsSvg.join('\n')}

    <!-- Month labels -->
${monthLabelsSvg.join('\n')}
  </g>

  <rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="10" fill="none" stroke="${t.border}" stroke-width="1"/>
</svg>
`;
}

async function main() {
  const token = resolveToken();
  const stats = await fetchTelemetry(token, USERNAME);

  mkdirSync(ASSETS_DIR, { recursive: true });
  const darkSvg = renderTelemetrySvg(stats, 'dark');
  const lightSvg = renderTelemetrySvg(stats, 'light');

  const darkPath = resolve(ASSETS_DIR, 'telemetry-dark.svg');
  const lightPath = resolve(ASSETS_DIR, 'telemetry-light.svg');

  writeFileSync(darkPath, darkSvg, 'utf8');
  writeFileSync(lightPath, lightSvg, 'utf8');

  console.log(
    `Generated telemetry SVGs for @${stats.username}: allTime=${stats.allTimeContributions}, last12m=${stats.last12mContributions}, publicRepos=${stats.publicRepos}, peakWeek=${stats.peakWeekCount} (${stats.peakWeekLabel})`
  );
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
