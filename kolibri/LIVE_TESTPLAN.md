# KOLIBRI — stappenplan naar live

**Voortgang bekijken:** dashboard → tab **Voortgang naar live**. Dat werkt ook als de desk nog niet
draait: `kolibri dashboard` (zelfde adres en toegangscode). Je ziet bovenaan het oordeel (op koers /
let op / niet op koers), daaronder het stappenplan, de opgetelde R per trade, het gemiddelde van de
laatste 20 trades tegenover de backtest, en per graduatie-check hoe ver je van de lat zit.

Elke fase heeft een **ga/stop-criterium**. Haal je dat niet, dan ga je niet door: dan is "niet
live gaan" de juiste uitkomst. `kolibri preflight` laat op elk moment zien waar je staat en wat de
volgende stap is. Reken op **6–10 weken** van nu tot live met normale ordergrootte.

Commando's staan als `kolibri …`. Met Docker: `docker compose run --rm kolibri kolibri …`.

---

## Fase 0 — Server klaarzetten (dag 0, ± 1 uur)

1. Huur een kleine Linux-VPS in de EU (2 vCPU / 4 GB is genoeg), Ubuntu 24.04.
2. Basis:
   ```bash
   sudo apt update && sudo apt install -y docker.io docker-compose-v2 git chrony
   sudo ufw allow OpenSSH && sudo ufw enable        # alleen SSH open; het dashboard gaat via een tunnel
   chronyc tracking                                  # klok moet synchroon lopen (afwijking < 100 ms)
   git clone https://github.com/rinvexz-hue/ponytail.git && cd ponytail/kolibri
   cp .env.example .env
   mkdir -p data && sudo chown -R 10001:10001 data config   # de container draait als gebruiker 10001
   ```
   Ubuntu installeert beveiligingsupdates automatisch. Een update van Docker herstart de container,
   en een herstart met een open positie betekent: alles verkopen en stoppen. Sluit Docker daarom uit
   van automatische updates en update het zelf als er geen positie open staat:
   ```bash
   echo 'Unattended-Upgrade::Package-Blacklist { "docker.io"; "containerd"; "runc"; };' \
     | sudo tee /etc/apt/apt.conf.d/51kolibri-no-docker-autoupdate
   ```
3. Zet in `.env`: `DASHBOARD_TOKEN` (32 willekeurige tekens: `openssl rand -hex 16`).
4. Telegram: maak een bot via @BotFather → zet `TELEGRAM_BOT_TOKEN`; stuur je bot een bericht en
   haal je chat-id op via `https://api.telegram.org/bot<TOKEN>/getUpdates` → `TELEGRAM_CHAT_ID`.
5. Dashboard bekijken vanaf je laptop: `ssh -L 8080:127.0.0.1:8080 jij@vps` → open
   `http://127.0.0.1:8080`.

**Ga verder als:** `kolibri preflight` de punten onder "5. Live-voorbereiding" behalve de Kraken-sleutels groen toont.

---

## Fase 1 — Historische data (dag 0–1, enkele uren, loopt vanzelf)

```bash
kolibri download --days 120      # bouwt 1-minuut candles uit Kraken-trades; hervat waar hij stopte
```
Draai dit in `tmux`/`screen`, het duurt uren (Kraken beperkt het aantal verzoeken).

**Ga verder als:** preflight "minste historie ≥ 90 dagen" groen toont.

---

## Fase 2 — Backtest en optimalisatie (dag 1, ± 30 min)

Alles in één keer (download, backtest per setup, GOD MODE-regels kaal, optimizer, graduatie en de
casino-checklist), met één oordeel STOP / DOOR NAAR PAPER aan het eind:
```bash
kolibri research --days 120      # rapport: data/research_report.md
```
Of stap voor stap:
```bash
kolibri backtest --days 120      # netto resultaat na fees, per setup en per munt
kolibri optimize --days 120      # robuuste zoektocht + winkans-kalibratie; leest data/optimize_report.md
```
- De optimizer houdt de laatste 25 % van de data apart (holdout), kiest op stabiliteit over 4
  tijdvakken, en adviseert alleen een wijziging als die ook op de holdout standhoudt.
- Advies "nieuwe parameters toepassen" → `kolibri optimize --days 120 --apply` (schrijft
  `config/local.yaml`). Advies "houden" → niets doen; dat is een prima uitkomst.
- Zet ook je **echte Kraken fee-niveau** in `config/local.yaml`:
  ```yaml
  venues:
    kraken: {maker_fee: "0.0022", taker_fee: "0.0038"}   # voorbeeld: niveau bij $10k volume of ~$20k tegoed
  ```

**Stop als:** de backtest na kosten een negatieve verwachting (expectancy) heeft of < 30 trades in
120 dagen. Dan levert live gaan op dit fee-niveau verwacht verlies op.

---

> **Geen trades na deze fase?** Zonder gemeten voordeel is de verwachte winst na Kraken-fees negatief en
> weigert KOLIBRI elke trade. Zegt `research` STOP, begin dan niet aan fase 3: paper trading levert dan niets op.

## Fase 3 — Paper trading (minimaal 2 weken, liefst 4)

```bash
docker compose up -d --build     # MODE=paper staat in .env
```
- Dagelijks: Telegram-dagrapport (00:00 UTC). Wekelijks: dashboard → "Waarom signalen werden
  afgewezen" (welke controle blokkeert het vaakst?) en de vermogenslijn.
- Wijzig in deze periode **niets** aan de instellingen (anders begint het bewijs opnieuw).

Na ≥ 14 dagen en ≥ 10 paper trades:
```bash
kolibri graduate --days 120      # leest automatisch het paper-journaal
```
**Ga verder als:** de uitkomst `CANARY ONLY` of `GRADUATED` is (`data/graduation_report.md`).
Kijk ook op de dashboard-tab **Kwant**: de casino-checklist laat per regel zien wat er nog ontbreekt
(verwachte winst na kosten, genoeg trades, t-score tegen geluk, inzet onder halve Kelly).
**Stop als:** `DO NOT GO LIVE`: kijk in het rapport welke checks falen.

---

## Fase 4 — Kraken voorbereiden (± 30 min)

1. Maak in Kraken Pro een **aparte subaccount** voor KOLIBRI. Zet er alleen EUR op: voor de canary
   ± €300–€500. Zet op die subaccount **Auto Earn uit**. Saldo in Auto Earn heet bij de API
   `EUR.F` of `BTC.F`; KOLIBRI ziet dat niet als handelssaldo en weigert te starten zolang het er staat.
2. Maak een API-sleutel op die subaccount met **alleen**: *Query Funds*, *Query Open Orders &
   Trades*, *Query Closed Orders & Trades*, *Create & Modify Orders*, *Cancel/Close Orders*,
   *WebSocket interface*. **Nooit** *Withdraw Funds*. Zet de **IP-allowlist** op het IP van je VPS.
3. Zet `KRAKEN_API_KEY` en `KRAKEN_API_SECRET` in `.env`.
4. Controle (plaatst géén orders):
   ```bash
   kolibri check-live
   ```
   Dit toont je saldo en controleert prijsstap, lotgrootte, minimale ordergrootte, het fee-niveau
   dat Kraken jou echt rekent, en dat de sleutel **geen geld kan opnemen**. Kan hij dat wel (of is
   het niet te bewijzen), dan weigert check-live én weigert live te starten: maak een nieuwe sleutel.
   Draai check-live alleen als de desk **niet** draait: twee programma's met dezelfde sleutel
   veroorzaken Kraken-fouten ("Invalid nonce").
5. Fee-niveau: sinds juli 2026 telt Kraken het beste van je 30-dagen-volume óf je tegoed op Kraken
   (Assets on Platform). Meer tegoed op Kraken kan je fee-niveau dus verlagen. check-live toont wat
   je echt betaalt; zet dat in `config/local.yaml`.

**Ga verder als:** check-live `OK` zegt. Wijkt het fee-niveau af, zet het goed in `config/local.yaml`,
draai `kolibri graduate` opnieuw (de config is veranderd) en dan check-live nog eens.

---

## Fase 5 — Canary: echt geld, minimale orders (1–3 weken)

In `.env`: `MODE=live` en `LIVE_CONFIRM=I_ACCEPT_THE_RISK`, dan `docker compose up -d`.
Met een `CANARY ONLY`-rapport begrenst KOLIBRI elke order op **€25** (`execution.canary_notional`).
Je test de echte uitvoering, niet de winst.

Controleer bij de **eerste 3 trades** in Kraken zelf:
- [ ] de instaporder was een limietorder (post-only) en werd gevuld;
- [ ] direct daarna staat er een **stop-loss order** bij Kraken;
- [ ] bij +1R wordt de helft verkocht en schuift de stop naar instap + kosten;
- [ ] de fees staan in EUR;
- [ ] dashboard en Kraken tonen dezelfde positie, en er komen geen noodstop-meldingen.

Oefen één keer bewust de noodprocedures (met een kleine open positie):
- [ ] **NOODSTOP** op het dashboard → alles gesloten, handel gestopt, Telegram-alarm. Daarna **Hervatten**.
- [ ] `docker compose restart` met een open positie → bij opstart wordt de positie gesloten en
      stopt de handel (bewust, fail-closed). Daarna `kolibri rearm` of de knop **Hervatten**.

Na ≥ 10 canary-trades zonder automatische noodstops:
```bash
kolibri graduate --days 120      # leest paper- én live-journaal
```
**Ga verder als:** `GRADUATED`. **Stop als:** automatische noodstops, of de canary-resultaten
zijn duidelijk slechter dan paper. Zoek eerst de oorzaak uit (slippage? fills? fees?).

---

## Fase 6 — Live-small: normale ordergrootte (≥ 4 weken)

Zet op de subaccount maximaal **10 %** van het kapitaal dat je uiteindelijk wilt inzetten. Daarna
geldt de normale grootte: 0,25 % risico per trade, max 1 % in totaal, 1x, alleen kopen. Start opnieuw.

Automatische beveiliging (je hoeft niets te doen):
- dagverlies −2 % → alles dicht, stop tot de volgende dag;
- weekverlies −5 % of −8 % vanaf de top → stop tot jij hervat.

**Stop zelf** (NOODSTOP en uitzoeken) bij:
- een noodstop die je niet kunt verklaren;
- 3 weken op rij verlies;
- drift-meldingen: live wijkt duidelijk af van de backtest.

---

## Fase 7 — Opschalen

Pas na ≥ 50 live trades die in lijn liggen met de backtest. Hoogstens verdubbelen per maand, en elke
maand opnieuw `kolibri graduate` (het rapport verloopt na 30 dagen).

---

## Altijd onthouden
- Elke wijziging aan de handelsinstellingen verandert de config-vingerafdruk. Live start daarna
  niet tot je opnieuw `kolibri graduate` draait.
- Paper en live hebben elk een eigen journaal: `data/kolibri-paper.sqlite` en `data/kolibri-live.sqlite`.
- Geen trade is ook een uitkomst: bij Kraken-fees verwacht je weinig trades.
- Dit systeem garandeert geen winst. Zet nooit geld in dat je niet kunt missen.

---

## Bijlage — de TradingView-indicator "GOD MODE SCALPER" testen

De broncode van die indicator is afgeschermd. KOLIBRI kan hem daarom op twee manieren gebruiken.
Begin met A: dat kost niets en geeft binnen een uur een eerlijk antwoord.

### A. De nagebouwde versie (setup `E_gm`)

Dezelfde opzet, maar met eigen, open regels:
- koersrichting boven de lange trendlijn (EMA 200) en een zero-lag-trendlijn die meedraait;
- de slotkoers breekt het hoogste punt van de laatste 20 candles;
- stop op 1,2× ATR en één doel op 1,5× het risico.

De setup staat standaard aan, maar gaat door alle KOLIBRI-controles. Wil je de regels kaal testen
(zoals de indicator ze zelf zou handelen), zet dan in `config/local.yaml`:
```yaml
strategy:
  raw_setups: [E_gm]
```
en draai `kolibri backtest --days 120`. Kijk in de uitvoer bij `by_setup` → `E_gm`: het
gemiddelde resultaat per trade (`expectancy_r`) **na kosten**. Negatief = niet doen.

### B. De echte indicator via TradingView-alerts (webhook)

Nodig:
- een betaald TradingView-abonnement met webhooks (TradingView eist ook 2FA);
- een domeinnaam die naar je VPS wijst (gratis kan via duckdns.org).

1. Zet in `.env`:
   - `TV_WEBHOOK_SECRET=` met als waarde de uitvoer van `openssl rand -hex 16`;
   - `TV_WEBHOOK_DOMAIN=jouwnaam.duckdns.org`.
2. Open poort 80 en 443 en start KOLIBRI met de webhook-ingang:
   ```bash
   sudo ufw allow 80 && sudo ufw allow 443
   docker compose --profile webhook up -d
   ```
   Alleen de vier IP-adressen van TradingView mogen `POST /tv` aanroepen; al het andere krijgt 404.
   Het dashboard blijft gewoon alleen via je SSH-tunnel bereikbaar.
3. Maak in TradingView op een Kraken-grafiek (bijv. `KRAKEN:BTCEUR`) een alert op het
   **BUY**-signaal van de indicator:
   - Webhook URL: `https://jouwnaam.duckdns.org/tv`
   - Bericht (exact zo, met je eigen geheim):
     ```json
     {"secret": "JOUW_TV_WEBHOOK_SECRET", "symbol": "{{ticker}}", "side": "buy"}
     ```
   KOLIBRI zet de stop zelf op 1,2× ATR en het doel op 1,5R. Gebruik `"sl"` en `"tp"` alleen als je
   vaste getallen wilt meesturen.
4. Een SELL-signaal kan op Kraken spot niet uitgevoerd worden (geen short). KOLIBRI legt het vast als
   afgewezen.
5. Elk signaal gaat door de normale controles. Wil je in **paper** kaal testen hoe de indicator het
   doet, zet dan `raw_setups: [TV_signal]` (of `[E_gm, TV_signal]`) in `config/local.yaml`.
   Live weigert te starten zolang er iets in `raw_setups` staat.

Op het dashboard zie je per signaal of het een trade werd, en anders welke controle het tegenhield
("Waarom signalen werden afgewezen").
