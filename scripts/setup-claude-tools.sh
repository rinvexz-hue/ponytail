#!/usr/bin/env bash
# setup-claude-tools.sh — zet ponytail, de scrapling-skill, de Obsidian-skills
# en een obsidian-mind vault klaar voor Claude Code.
#
# Gebruik (macOS / Linux / WSL / Git Bash op Windows):
#   bash setup-claude-tools.sh
#   VAULT_DIR="$HOME/Documents/obsidian-mind" bash setup-claude-tools.sh   # andere vault-map
#   SKIP_BROWSERS=1 bash setup-claude-tools.sh                             # sla scrapling-browsers (~500 MB) over
#
# Veilig om opnieuw te draaien: bestaande skills worden eerst gebackupt, een bestaande vault wordt niet overschreven.

set -euo pipefail

VAULT_DIR="${VAULT_DIR:-$HOME/obsidian-mind}"
SKILLS_DIR="$HOME/.claude/skills"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

ok()   { printf '\033[32m✔\033[0m %s\n' "$*"; }
warn() { printf '\033[33m!\033[0m %s\n' "$*"; }
step() { printf '\n\033[1m== %s\033[0m\n' "$*"; }

command -v git >/dev/null || { echo "git ontbreekt — installeer git en draai opnieuw."; exit 1; }
mkdir -p "$SKILLS_DIR"

# Kopieer een skill-map naar ~/.claude/skills/<naam>, met backup van een eventuele oude versie.
install_skill() {
  local src="$1" name="$2" dest="$SKILLS_DIR/$2"
  # eerst de bron checken, anders staat de oude skill in de backup en blijft er een lege map over
  [ -f "$src/SKILL.md" ] || { warn "skill '$name' niet gevonden in $src — overgeslagen"; return 0; }
  if [ -e "$dest" ]; then
    # buiten ~/.claude/skills, anders laadt Claude de backup als dubbele skill
    local bak="$HOME/.claude/skills-backup/$name-$(date +%Y%m%d%H%M%S)"
    mkdir -p "$(dirname "$bak")" && mv "$dest" "$bak"
    warn "bestaande skill '$name' gebackupt → $bak"
  fi
  mkdir -p "$dest"
  cp -R "$src"/. "$dest"/
  rm -rf "$dest/.git" "$dest/tests"
  ok "skill '$name' → $dest"
}

# ---------------------------------------------------------------- 1. ponytail
step "1/4 ponytail (Claude Code-plugin)"
if command -v claude >/dev/null && claude plugin marketplace add DietrichGebert/ponytail >/dev/null 2>&1 \
   && claude plugin install ponytail@ponytail >/dev/null 2>&1; then
  ok "ponytail geïnstalleerd als plugin"
else
  warn "kon de plugin niet via de CLI installeren. Typ in Claude Code:"
  echo "     /plugin marketplace add DietrichGebert/ponytail"
  echo "     /plugin install ponytail@ponytail"
fi
command -v node >/dev/null || warn "node staat niet op je PATH — ponytail's always-on hook blijft dan stil (skills werken wel)."

# ---------------------------------------------------------------- 2. scrapling
step "2/4 scrapling-skill"
git clone -q --depth 1 https://github.com/rinvexz-hue/claude-code-skill-scrapling "$TMP/scrapling"
install_skill "$TMP/scrapling" scrapling

PY="$(command -v python3 || command -v python || true)"
if [ -n "$PY" ]; then
  if "$PY" -m pip install --user -q "scrapling[fetchers]" 2>/dev/null \
     || "$PY" -m pip install --user -q --break-system-packages "scrapling[fetchers]" 2>/dev/null; then
    ok "python-pakket scrapling geïnstalleerd"
    if [ "${SKIP_BROWSERS:-0}" = 1 ]; then
      warn "browsers overgeslagen — later: scrapling install"
    elif command -v scrapling >/dev/null && scrapling install >/dev/null 2>&1; then
      ok "scrapling-browsers gedownload"
    else
      warn "browsers niet gedownload — draai later: scrapling install  (of: $PY -m scrapling install)"
    fi
  else
    warn "pip-installatie mislukt — doe handmatig: pip install \"scrapling[fetchers]\" && scrapling install"
  fi
else
  warn "geen python gevonden — de skill staat klaar, maar installeer later: pip install \"scrapling[fetchers]\""
fi

# ---------------------------------------------------------------- 3. obsidian-mind vault
step "3/4 obsidian-mind vault → $VAULT_DIR"
if [ -e "$VAULT_DIR" ]; then
  warn "$VAULT_DIR bestaat al — niet aangeraakt"
else
  git clone -q --depth 1 https://github.com/breferrari/obsidian-mind "$VAULT_DIR"
  git -C "$VAULT_DIR" remote rename origin upstream   # updates later ophalen: git pull upstream main
  ok "vault klaar (hooks + /om-*-commando's werken als je 'claude' in deze map start)"
fi
if command -v node >/dev/null; then
  NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
  [ "$NODE_MAJOR" -ge 22 ] && ok "node $NODE_MAJOR — hooks draaien" \
    || warn "node $NODE_MAJOR gevonden; obsidian-mind-hooks hebben node 22+ nodig"
else
  warn "node ontbreekt — obsidian-mind-hooks hebben node 22+ nodig"
fi

# ---------------------------------------------------------------- 4. Obsidian-skills (overal bruikbaar, ook in Jarvis OS)
step "4/4 Obsidian-skills op gebruikersniveau"
SRC="$VAULT_DIR/.claude/skills"
[ -d "$SRC" ] || { git clone -q --depth 1 https://github.com/breferrari/obsidian-mind "$TMP/om"; SRC="$TMP/om/.claude/skills"; }
for s in obsidian-markdown obsidian-bases obsidian-cli json-canvas defuddle; do
  install_skill "$SRC/$s" "$s"
done

step "Klaar"
cat <<EOT
Volgende stappen:
  1. Open $VAULT_DIR in Obsidian als vault en zet Settings → General → Obsidian CLI aan (Obsidian 1.12+).
  2. Vul brain/North Star.md in met je doelen.
  3. cd "$VAULT_DIR" && claude   → probeer /om-standup of /om-dump
  4. In elk ander project: /ponytail staat standaard aan; de scrapling- en Obsidian-skills laden vanzelf als ze passen.
EOT
