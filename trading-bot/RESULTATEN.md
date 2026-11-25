# Tradingbot: resultaten en handleiding

## Kort
- **Strategie:** trendvolgen op BTC, ETH en SOL (EUR, Kraken), 4-uurs candles, alleen kopen (long).
  - Instappen: de slotkoers breekt boven de hoogste prijs van de laatste 20 candles.
  - Uitstappen: een stop die meeschuift op 5x ATR (ATR = gemiddelde koersbeweging per candle) onder de hoogste slotkoers sinds instap.
- **Markt-schakelaar:** de bot koopt alleen als de koers boven het 200-daags gemiddelde staat. Draait de markt naar dalend, dan koopt hij niets nieuws, en de meeschuivende stop sluit open posities.
- **Eerlijke verwachting:**
  - Buiten de trainingsdata, met jaarlijks opnieuw kiezen van de instellingen: **ca. 14% per jaar, grootste daling 14%**, met 1% risico per trade.
  - BTC kopen en vasthouden haalde ca. 36% per jaar, maar met een daling van **-77%**.
  - De bot ruilt rendement in een stierenmarkt in voor veel kleinere verliezen in een berenmarkt.
- **Status nu (25-11-2026):** BTC, ETH en SOL staan alle drie onder hun 200-daags gemiddelde, dus de bot koopt niets. Dat is precies de bedoeling.

## Hoe getest
- **Data:** echte 4-uurs candles van 2017-08 tot 2026-11 (Binance-archief, alleen als koersbron).
  - De koersverhoudingen in EUR op Kraken zijn vrijwel gelijk, maar dat is een aanname.
- **Kosten:** 0,40% fee per kant (Kraken Pro taker, laagste tier; controleer zelf het actuele tarief) plus 0,05% slippage.
- **Vulling van orders:** de bot beslist op de slotkoers en koopt bij de opening van de volgende candle. Stops worden gevuld op de stopprijs, of op de opening als de koers erdoorheen gapte.
- **Onderzoek:**
  - 120 varianten geoptimaliseerd op 2017–2022.
  - Daarna één keer getest op 2023–2026, data die hij nooit eerder had gezien.
  - Daarnaast een walk-forward: elk jaar opnieuw kiezen met alleen eerdere data, en dan dat jaar traden.
- **Robuustheid:** de instellingen liggen op een vlak plateau. Uitbraak na 20, 55 of 180 candles en een stop van 4–5x ATR geven allemaal een Sharpe van ongeveer 1,0. Dat wijst op een echt patroon en niet op toeval.

## Resultaten walk-forward (2020–2026, buiten de trainingsdata)

| Variant | Rendement/jaar | Grootste daling | Sharpe | Trades |
|---|---|---|---|---|
| **Gekozen: alleen long, geen gedwongen verkoop bij omslag** | **14,6%** | **-13,6%** | **1,11** | 226 |
| Met gedwongen verkoop bij omslag van de markt | 13,6% | -17,5% | 1,02 | 266 |
| Met shorten in dalende markt | 10,6% | -16,0% | 0,85 | 275 |
| Daily candles in plaats van 4h | 8,9% | -9,5% | 1,01 | 73 |
| Buy & hold BTC | 35,7% | -76,6% | 0,82 | – |

Per jaar (gekozen variant): 2021 +31%, 2022 -2% (BTC -65%), 2023 +30%, 2024 +4%, 2025 -2%, 2026 -2%.

### Risico per trade: meer winst betekent grotere dalingen

Gemeten zonder noodstop.

| Risico/trade | Rendement/jaar | Grootste daling | Slechtste 5% bij geschudde volgorde (Monte Carlo) |
|---|---|---|---|
| 0,5% | 5,5% | -8% | -10% |
| **1% (ingesteld)** | **10–15%** | **-14 tot -16%** | **-15 tot -20%** |
| 1,5% | 15% | -23% | -28% |
| 3% | 23% | -44% | -43% |

Meer winst kan alleen met meer risico; er is geen instelling die allebei geeft. Kies je 1,5%, zet dan ook `kill_dd` op 0.30. Anders gaat de noodstop vaak af bij gewone schommelingen.

### Wat werkte NIET (en daarom uit staat)
- **Shorten** (inzetten op dalende koersen): het won in 2018/2022, maar verloor buiten de trainingsdata. Kraken-margin is bovendien duur (ongeveer 0,02% per 4 uur; controleer dit zelf) en voor Nederlandse particulieren mogelijk niet beschikbaar.
- **Gedwongen verkoop zodra de markt omslaat:** die verkoopt winnaars bij een tijdelijke dip. De meeschuivende stop doet het beter. Je kunt het aanzetten met `regime_exit: true`.
- **Hogere kosten:** met dubbele fees daalt het rendement van 10,6% naar 6% per jaar. Kosten zijn je grootste vijand.

## Bestanden
- `config.yaml`: alle instellingen, met Nederlandse uitleg per regel.
- `strategy.py`: signalen en risicoregels. Dezelfde code draait in de backtest en live.
- `bot.py`: de bot.
  - Haalt koersen op, laat elke order door de risicoregels gaan, plaatst orders en een stop op de beurs, en houdt een logboek bij (SQLite).
  - Stuurt een Telegram-rapport.
- `backtest.py`, `research.py`, `walkforward.py`: het onderzoek, opnieuw te draaien.
- `test_bot.py`: stresstests.
  - Bot en backtest geven dezelfde trades (50 tegen 49 in 2024).
  - Gedekt: dubbele order, herstart midden in een trade, flash crash van -20%, verouderde koersdata, API-timeout, de maximale positiegrootte, de noodstop en een gedeeltelijke vulling.
- `MASTERPROMPT.md`: de prompt.

Opnieuw draaien:
```
python3 fetch_data.py        # koersdata downloaden
python3 test_bot.py          # alle stresstests
python3 walkforward.py 0.01  # eerlijke test met 1% risico
```

## Live zetten (stappen)
1. Huur een kleine VPS in de EU (bijv. Hetzner, ca. 5 euro per maand) en installeer Docker.
2. Maak een Telegram-bot via @BotFather. Zet het token en je chat-id in `.env` (kopieer `.env.example`).
3. **4 weken oefenen:** start met `mode: paper` en `docker compose up -d`. Elke ochtend krijg je een rapport.
4. Maak een Kraken API-sleutel aan.
   - **Nooit** het recht om geld op te nemen aanzetten.
   - Beperk de sleutel tot het IP-adres van je server.
   - Zet de sleutel in `.env`.
5. Gebruik een apart Kraken-(sub)account met alleen EUR. De bot stopt als er crypto op staat die hij niet zelf kocht.
6. Pas na 4 weken zonder verrassingen: zet `mode: live` en `go_live: "go live"`, met maximaal 10% van je geplande inleg.

## Waarom dit kan mislukken (en wat ertegen doet)
| Risico | Oplossing |
|---|---|
| De toekomst lijkt niet op het verleden; het voordeel van de strategie is sinds 2024 kleiner | Walk-forward elk jaar opnieuw draaien. Stoppen als live 30% slechter loopt dan de backtest. |
| De bot mist een groot deel van een stierenmarkt (2024: +4% terwijl BTC +120% deed) | Bewuste ruil voor bescherming in berenmarkten. Wil je meer upside, houd dan een deel buiten de bot gewoon vast. |
| Fees vreten het voordeel op | Later: limit-orders, wat ca. +1,5% per jaar scheelt. Een hoger volume geeft ook een lagere fee-tier. |
| Stop wordt even geannuleerd bij het verschuiven (fractie van een seconde) | Klein risico. Te verbeteren met Kraken AmendOrder. |
| Kraken in onderhoud of de API valt weg | De stop staat op de beurs zelf. De bot slaat de cyclus over en meldt het. |
| Je zet de risico-instelling hoger na een paar winsten | De regels staan in de config. Verander ze pas na een nieuwe backtest. |
| Belasting | Crypto valt voor particulieren normaal in box 3. Bij zeer actief handelen kan dat anders liggen; vraag een adviseur. Het journaal bevat alle trades. |

Bewust **niet** gebruikt: Krakens "dead man's switch" (CancelAllOrdersAfter). Die annuleert bij een crash van de bot ook je beschermende stops, en voor spot-posities is dat juist gevaarlijk.
