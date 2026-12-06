# Chaundoo Card Scan

Brother site to [Chaundoo Card Flipz](https://chaundoo.github.io/card-flipz/). Live at https://chaundoo.github.io/card-scan/

- **Scan:** snap a card. The site reads the number, set total or set code, and name on your phone (Tesseract.js), then lists matching cards with pictures. English and Japanese.
- **Card:** pick the printing and condition. Stamped and special versions TCGplayer sells separately (championship and Staff stamps, Build-a-Bear, World Championship decks, Prize Pack, Deck Exclusives…) show under Printing → "Stamped / special versions", and the eBay search and filter switch to that version. The list is `index/specials.json`, rebuilt weekly from tcgcsv.com by `scripts/build_specials.py`, which also saves TCGplayer's English card list in `index/tcgp/` so cards the catalog doesn't link to TCGplayer (Dialga LV.X DP17, Rayquaza ex δ 97/101…) still open their own TCGplayer page. You get TCGplayer, eBay last sold, eBay listings and PriceCharting links, plus quick TCGplayer prices.
- **Live comps:** with the helper userscript (`chaundoo-scan-helper.user.js`), **Open & read** opens each page in a new tab, reads the sales and listings shown there, and sends them back. No helper? Use **Paste**.
- **Fast TCGplayer read (helper v1.7+):** TCGplayer is read in the background from the same data feeds TCGplayer's page uses: all five conditions (NM–DMG) and their listings at once, in about a second, with no new tab. If TCGplayer refuses, Card Scan offers the old open-a-tab, page-by-page read.
- **Math:** comp value for your condition, vendor and eBay exits, walk-away max, opening offer, and a buy/negotiate/pass call on the sticker price. Lag flag when recent sales run ahead of the median.

Card catalog and pictures come from the free [TCGdex API](https://tcgdex.dev). Nothing here saves prices; live data lives in the open tab only.
