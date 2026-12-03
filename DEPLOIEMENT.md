# ✈ Mettre le site Carnet de vol en ligne — guide pas à pas

Compte 30 à 45 minutes la première fois. Tout est gratuit.

Ce que tu vas fabriquer :

| Morceau | À quoi ça sert | Image pour un enfant de 8 ans |
|---|---|---|
| **GitHub** | range et publie les fichiers du site | l'étagère où est rangé le jeu |
| **GitHub Pages** | met le site en ligne à une adresse | la vitrine où tout le monde peut jouer |
| **Google Cloud** | donne au site le droit de ranger dans le Drive de chacun | le badge d'accès aux coffres |
| **Le Drive de chaque pilote** | garde SES données | le coffre personnel de chaque joueur |

**Tu ne stockes aucune donnée chez toi** : chaque pilote a ses fichiers dans son propre Google Drive.

---

## Contenu du paquet

```
carnet-de-vol/
├── index.html             l'appli
├── engine.js              le moteur (calculs, contrôles du lecteur)
├── drive.js               la connexion Google et le stockage dans le Drive
├── config.js              ← LE SEUL FICHIER À REMPLIR (ton identifiant Google)
├── mentions-legales.html, cgu.html, confidentialite.html   pages légales (à compléter, voir étape 5)
├── manifest.json, icon-192.png, icon-512.png   icône sur l'écran d'accueil
└── beta/                  la même appli, version d'ESSAI (voir étape 7)
```

---

## Étape 1 — L'étagère : créer le dépôt GitHub

1. Va sur **https://github.com**, puis **Sign up**. Choisis un pseudo, par exemple `mich2`. Ce pseudo apparaîtra dans l'adresse du site.
2. Une fois connecté, clique sur **+** en haut à droite, puis **New repository**.
3. Remplis :
   - **Repository name** : `carnet-de-vol`
   - **Public**. C'est obligatoire pour que GitHub Pages soit gratuit. Le code est visible, mais **les données des pilotes ne sont pas dans GitHub** : elles sont dans leur Drive.
4. Clique sur **Create repository**.

## Étape 2 — Ranger les fichiers sur l'étagère

1. Dézippe le paquet sur ton Mac ou ton PC.
2. Sur la page de ton dépôt, clique sur le lien **uploading an existing file**, ou sur **Add file › Upload files**.
3. **Ouvre le dossier `carnet-de-vol` dézippé**, sélectionne **tout son contenu**, y compris le dossier `beta`, et glisse-le dans la page.
4. En bas, clique sur **Commit changes**.

> ⚠️ Les fichiers doivent être **à la racine** du dépôt : tu dois voir `index.html` directement dans la liste, pas un dossier `carnet-de-vol/`.

## Étape 3 — Ouvrir la vitrine : GitHub Pages

1. Dans ton dépôt, va dans **Settings** (onglet du haut), puis **Pages** (menu de gauche).
2. Dans **Source**, choisis **Deploy from a branch**. Dans **Branch**, choisis **main** et **/ (root)**, puis **Save**.
3. Attends 1 à 2 minutes et recharge la page. L'adresse s'affiche : **`https://mich2.github.io/carnet-de-vol/`**

Si tu ouvres l'adresse maintenant, l'appli marche en **mode démo** (bandeau jaune), car le badge Google n'est pas encore fait. C'est normal.

## Étape 4 — Le badge d'accès : Google Cloud (10 min)

1. Va sur **https://console.cloud.google.com**, connecté avec **ton** compte Gmail.
2. En haut, clique sur le sélecteur de projet, puis **Nouveau projet**. Nom : `Carnet de vol`, puis **Créer**. Vérifie ensuite que ce projet est bien sélectionné en haut.
3. **Activer la clé des coffres :** menu ☰ › **API et services › Bibliothèque**, cherche **Google Drive API**, puis **Activer**.
4. **La fiche d'identité de l'appli :** menu ☰ › **API et services › Écran de consentement OAuth** (parfois appelé **Google Auth Platform**), puis **Commencer** :
   - Nom de l'application : `Carnet de vol` ; e-mail d'assistance : le tien ;
   - Audience : **Externe** ;
   - Coordonnées : ton e-mail ;
   - accepte les conditions, puis **Créer**.
5. **La permission demandée :** dans **Accès aux données** (ou « Champs d'application »), clique sur **Ajouter ou supprimer des champs d'application**. Coche **`.../auth/drive.file`** (« Afficher, créer et supprimer les fichiers Google Drive que vous utilisez avec cette application »), puis **Mettre à jour** et **Enregistrer**.
   👉 C'est la **seule** permission : l'appli ne voit que les fichiers qu'elle crée, jamais le reste du Drive.
6. **Les copains autorisés :** dans **Audience**, rubrique **Utilisateurs tests**, clique sur **Add users**. Ajoute **ton adresse Gmail** et celle de chaque copain, puis **Enregistrer**.
7. **Le badge lui-même :** dans **Clients** (ou **Identifiants › Créer des identifiants › ID client OAuth**) :
   - Type d'application : **Application Web** ; nom : `Site Carnet de vol` ;
   - **Origines JavaScript autorisées** : clique sur **Ajouter un URI** et écris **`https://mich2.github.io`**. Mets ton pseudo, **sans** `/carnet-de-vol` et **sans** `/` à la fin ;
   - laisse « URI de redirection » vide, puis **Créer**.
8. Copie l'**ID client**. Il ressemble à `123456789-abc…xyz.apps.googleusercontent.com`.

> 🔑 **Garde ce projet Google Cloud toute ta vie.** C'est lui qui permettra plus tard de passer en version payante, ou de changer d'adresse, sans qu'aucun pilote ne perde ses données.

## Étape 5 — Mettre le badge dans le site

1. Dans ton dépôt GitHub, clique sur **`config.js`**, puis sur le crayon ✏️ (Edit).
2. Remplace `COLLE_ICI_TON_ID_CLIENT.apps.googleusercontent.com` par ton ID client, en gardant les apostrophes.
3. Clique sur **Commit changes**.
4. Fais **pareil** dans **`beta/config.js`**, avec le même ID, en laissant bien `channel: 'beta'`.
5. Dans `config.js`, la ligne **`brand`** est le nom affiché par l'appli et sur le PDF. Mets-y ta marque quand tu l'auras choisie.
6. Ouvre **`mentions-legales.html`**, **`cgu.html`** et **`confidentialite.html`** ✏️ et remplace chaque passage surligné **« À COMPLÉTER »** : ton nom, ton e-mail, et plus tard ton SIRET et tes prix. Recopie-les aussi dans `beta/`.

Une minute plus tard, le site est à jour.

## Étape 6 — Premier vol !

1. Ouvre **`https://mich2.github.io/carnet-de-vol/`**.
2. Touche **Se connecter avec Google**, choisis ton compte, puis **Continuer**. En mode test, Google affiche un avertissement : c'est normal.
3. L'appli crée dans **ton** Drive le dossier **Carnet de vol**. Tu peux saisir ton premier vol.
4. **Sur iPhone** : Safari › Partager › **Sur l'écran d'accueil**. **Sur Android** : Chrome › ⋮ › **Ajouter à l'écran d'accueil**.

**Récupérer ton carnet de la version Apps Script** (ou celui de ton copain) :
1. Dans Google Drive, ouvre la feuille **Carnet de vol – base de données**.
2. Va dans **Fichier › Télécharger › Microsoft Excel (.xlsx)**.
3. Dans le site, touche **⚙**, puis **Importer mon carnet de l'ancienne version**, et choisis le fichier.

Les vols, les reports et les fiches de licences sont repris, et rien n'est jamais importé deux fois.

**Donner l'appli à un copain** : ajoute son Gmail dans les **Utilisateurs tests** (étape 4.6), puis envoie-lui le lien.

> ℹ️ **Mode test :** Google limite l'appli à 100 utilisateurs tests et demande de se reconnecter environ une fois par semaine. Pour lever ces limites, voir l'étape 8.

---

## Étape 7 — Faire des modifications sans gêner ton copain

Tu as **deux adresses** :

| Adresse | Pour qui | Données utilisées |
|---|---|---|
| `…/carnet-de-vol/` | **version stable**, celle des copains | dossier Drive « Carnet de vol » |
| `…/carnet-de-vol/beta/` | **tes essais** (bandeau rouge « VERSION BÊTA ») | dossier Drive « **Carnet de vol (bêta)** » |

À sa première ouverture, la bêta part d'une **copie** de ton carnet. Elle ne touche **jamais** aux vraies données : tu peux tout casser sans risque.

**La routine :**
1. Je te donne de nouveaux fichiers → tu les mets **seulement dans le dossier `beta/`** du dépôt (Add file › Upload files, en étant dans `beta/`).
2. Tu testes sur **`…/carnet-de-vol/beta/`**.
3. Quand tout est bon, tu recopies les mêmes fichiers **à la racine**. **Ne remplace jamais `config.js`** : celui de la racine dit `stable`, celui de `beta/` dit `bêta`.
4. Ton copain voit la nouvelle version à sa prochaine ouverture, avec toutes ses données.

**Ce qui protège les données :**
- **Copie quotidienne :** chaque jour d'utilisation, une copie du carnet est rangée dans `Carnet de vol/Sauvegardes` (30 jours gardés).
- **Changement de format :** si une nouvelle version change le format des données, une copie est faite automatiquement avant la conversion.
- **Téléphone et ordinateur en même temps :** ce qu'a enregistré l'un n'est pas écrasé par l'autre, les deux sont fusionnés.
- **PDF à jour :** un PDF lisible du carnet est toujours dans le dossier.

## Étape 8 (plus tard) — Ouvrir à tout le monde, puis passer en payant

1. **Publier :** dans Google Cloud › **Audience**, clique sur **Publier l'application**. Comme on n'utilise que `drive.file` (permission non sensible), les limites du mode test disparaissent. Google peut toutefois demander de vérifier le nom et l'icône (marque), avec une page d'accueil et `confidentialite.html`.
2. **Un vrai nom de domaine** (≈ 10 €/an, ex. `carnetdevol.fr`) :
   - dans GitHub › Settings › Pages › **Custom domain** ;
   - puis ajoute la nouvelle adresse dans les **Origines JavaScript autorisées** du même badge Google.
3. **Un abonnement :** paiement (Stripe…) plus une petite vérification « cet e-mail a payé ». Les données restent dans le Drive des pilotes : rien à déménager.

---

## ✅ Avant de faire payer — la liste « zéro problème »

| # | À faire | Pourquoi |
|---|---|---|
| 1 | **Choisir une marque à toi** et vérifier qu'elle est libre sur **data.inpi.fr**, puis la déposer (≈ 190 € pour une classe, classe 9 ou 42) | « Carnet de vol » est un terme descriptif, impossible à protéger. Ne jamais utiliser le nom ni le logo d'un fabricant de carnets (dans l'appli, la pub, les réseaux). |
| 2 | **Statut** : micro-entreprise sur **autoentrepreneur.urssaf.fr** (gratuit) | Il faut un SIRET pour encaisser et le faire figurer dans les mentions légales. |
| 3 | **Compléter** `mentions-legales.html`, `cgu.html`, `confidentialite.html` | Obligatoires pour un site qui vend (LCEN, Code de la consommation, RGPD). |
| 4 | **Adhérer à un médiateur de la consommation** et l'indiquer dans les CGU | Obligatoire dès que tu vends à des particuliers. |
| 5 | **Lecture IA en offre payante** : la clé Gemini doit avoir la facturation activée | Les conditions de Google imposent l'offre payante pour une appli proposée en Europe. Le mieux pour une version payante : une seule clé, la tienne, cachée derrière un petit serveur (je peux le faire), le coût étant inclus dans l'abonnement. |
| 6 | **Publier l'appli chez Google** et faire **vérifier la marque** (nom, logo, liens vers les pages légales) | Supprime l'écran d'avertissement et la limite de 100 utilisateurs. |
| 7 | **Paiement** (Stripe ou équivalent) | Je peux l'ajouter : lien de paiement + vérification de l'abonnement. |
| 8 | **Faire relire CGU et confidentialité par un avocat** (quelques centaines d'euros) | Les modèles fournis sont une bonne base mais pas un avis juridique. Point d'attention : le droit de rétractation pour un abonnement numérique. |

## En cas de problème

| Symptôme | Solution |
|---|---|
| Bandeau jaune « Mode démo » | `config.js` n'a pas encore ton ID client (étape 5), ou la page n'est pas encore rechargée (attends 1 min, puis Cmd+Maj+R). |
| « Error 400: redirect_uri_mismatch » ou « origin_mismatch » | L'origine autorisée doit être exactement `https://TONPSEUDO.github.io`, sans chemin ni `/` final. |
| « Accès bloqué : l'appli n'a pas terminé la validation » | La personne n'est pas dans les **Utilisateurs tests** (étape 4.6). |
| La fenêtre Google ne s'ouvre pas | Autorise les fenêtres pop-up pour le site, ou ouvre-le dans Safari ou Chrome plutôt que depuis une appli de messagerie. |
| « Connexion Google expirée » | Normal toutes les heures environ : touche **Se reconnecter**. |
| Je ne retrouve plus mes données | Vérifie que le dossier **Carnet de vol** et le fichier **carnet-de-vol.json** n'ont pas été renommés ni mis à la corbeille. En cas de pépin, `Sauvegardes/` contient les copies des jours précédents. |
