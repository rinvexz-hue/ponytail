#!/usr/bin/env bash
# github-opruimen.sh — ruimt het account rinvexz-hue op met de GitHub CLI (gh).
#
#   bash github-opruimen.sh              # proefdraai: laat alleen zien wat er zou gebeuren
#   bash github-opruimen.sh --uitvoeren  # voert het echt uit (vraagt eerst om bevestiging)
#
# Vóór elke verwijdering: mirror-backup naar ./backup/<repo>.git, en bij een fork wordt het
# originele project ge-sterd (en gelogd in backup/forks.txt). Mislukt een van beide, dan wordt
# die repo NIET verwijderd. Een verwijderde fork kun je niet herstellen; niet-forks wel,
# 90 dagen lang via Settings → Repositories → Deleted repositories.

set -uo pipefail
OWNER="rinvexz-hue"
MALWARE="kling-ai-video-free-credits-2026"   # niet sterren, niet klonen

VERWIJDEREN=(
  "$MALWARE"   # malware-lokker
  ChatGPT_DAN
  watermarks-remover
  openclaude
  Clawd-Code
  wstrade-api
  EA31337
  next-saas-stripe-starter
  knowledge-work-plugins
  pm-claude-skills
  academic-research-skills
  fieldnote
  Open-Generative-AI
)

ARCHIVEREN=(   # alleen-lezen, blijft zichtbaar; terugdraaien kan via Settings → Unarchive
  ponytail     # bevat dit script: archiveer pas als er niets meer gepusht hoeft te worden
  awesome-claude-skills
  deepbeepmeep_Wan2GP
  VoiceStudio
  agency-agents
)

# Blijft ongemoeid: wegwezen, Kraken-trading-desk, AU-XAU-CRYPTO-bot, alpharadar, Kronos,
# SaaS-Boilerplate, marketingskills, claude-skills, open-higgsfield, obsidian-mind,
# claude-code-skill-scrapling

DOEN=0; [ "${1:-}" = "--uitvoeren" ] && DOEN=1

echo "Verwijderen (${#VERWIJDEREN[@]}):"; printf '  - %s\n' "${VERWIJDEREN[@]}"
echo "Archiveren (${#ARCHIVEREN[@]}):";  printf '  - %s\n' "${ARCHIVEREN[@]}"

if [ "$DOEN" = 0 ]; then
  echo; echo "Proefdraai — er is niets veranderd. Draai met --uitvoeren om het echt te doen."
  exit 0
fi

command -v gh >/dev/null  || { echo "gh ontbreekt: https://cli.github.com (macOS: brew install gh)"; exit 1; }
command -v git >/dev/null || { echo "git ontbreekt."; exit 1; }
gh auth status >/dev/null 2>&1 || gh auth login
echo; echo "Toestemming 'delete_repo' toevoegen aan je login (browser opent mogelijk)…"
gh auth refresh -h github.com -s delete_repo || exit 1

echo; read -r -p "Typ OPRUIMEN om ${#VERWIJDEREN[@]} repos te verwijderen en ${#ARCHIVEREN[@]} te archiveren: " antwoord
[ "$antwoord" = "OPRUIMEN" ] || { echo "Afgebroken."; exit 1; }

mkdir -p backup
fout=0
for r in "${VERWIJDEREN[@]}"; do
  if [ "$r" != "$MALWARE" ]; then
    if [ ! -d "backup/$r.git" ]; then
      git clone --mirror -q "https://github.com/$OWNER/$r.git" "backup/$r.git" \
        || { echo "✘ backup mislukt, overgeslagen: $r"; rm -rf "backup/$r.git"; fout=1; continue; }
    fi
    parent="$(gh repo view "$OWNER/$r" --json parent -q '.parent | "\(.owner.login)/\(.name)"' 2>/dev/null || true)"
    if [ -n "$parent" ] && [ "$parent" != "null/null" ]; then
      gh api -X PUT "/user/starred/$parent" --silent \
        || { echo "✘ ster mislukt, overgeslagen: $r"; fout=1; continue; }
      echo "  ★ $parent"; echo "$r -> $parent" >> backup/forks.txt
    fi
  fi
  if gh repo delete "$OWNER/$r" --yes; then echo "✔ verwijderd: $r"; else echo "✘ mislukt:  $r"; fout=1; fi
done
for r in "${ARCHIVEREN[@]}"; do
  if gh repo archive "$OWNER/$r" --yes; then echo "✔ gearchiveerd: $r"; else echo "✘ mislukt:      $r"; fout=1; fi
done

echo; [ "$fout" = 0 ] && echo "Klaar. Backups staan in ./backup" || echo "Klaar, met fouten hierboven. Backups staan in ./backup"
