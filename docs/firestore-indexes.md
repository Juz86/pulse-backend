# Firestore-indexen

Firestore-query's die een filter met een sortering combineren hebben vaak een
samengestelde index nodig. Alle Pulse-indexen staan daarom in
`firestore.indexes.json` en horen bij de backendbroncode.

## Werkwijze bij een nieuwe query

1. Voeg of wijzig de query.
2. Voeg de benodigde index toe aan `firestore.indexes.json`.
3. Voeg een test toe of werk de bestaande indexcontracttest bij.
4. Laat de backendtests in GitHub slagen.
5. Deploy de index vóór of tegelijk met de backendrelease:

   ```sh
   firebase deploy --only firestore:indexes --project pulse-messenger-3cb9d
   ```

6. Wacht in Firebase Console totdat de index **Enabled** is voordat de
   bijbehorende functie als live wordt beschouwd.

De Firestore-indexdeploy staat los van de Railway-backenddeploy. Een Railway
deploy alleen maakt geen Firestore-indexen aan.
