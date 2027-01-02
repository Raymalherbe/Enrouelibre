# EnRoueLibre — routes réelles

![Logo EnRoueLibre](public/logo.png)

Prototype fonctionnel d'EnRoueLibre, un vélo immersif en 3D, jouable **dans Chrome Android**,
sur les **vraies routes** et le **vrai relief** d'OpenStreetMap. Pas de parcours fictif :
on choisit un point de départ sur la carte, on part dans le sens voulu, et à chaque
intersection réelle on choisit sa direction (par défaut : tout droit).

## Lancer

```bash
npm install
npm run dev -- --host        # http://<ip-du-pc>:3000
```

Sur le téléphone (même Wi-Fi) : ouvrir `http://<ip-du-pc>:3000`, puis faire
« Ajouter à l'écran d'accueil » pour le mode plein écran.

Build de production :

```bash
npm run build && npm run preview -- --host
```

## Vérification

```bash
npm run test:headless
```

Test headless, sans navigateur ni WebGL : il fait rouler le contrôleur de balade sur
un réseau routier synthétique (virage à 90° dans une route, épingle, carrefour en T,
croisement en croix, croisement oblique, traversée tout droit) et vérifie que le cap du
cycliste suit la direction réellement parcourue, pas la tangente de la route. Il couvre
aussi le calcul de collision de la caméra avec les bâtiments, le suivi d'une flèche
de direction verrouillée et la traversée d'un pont (le vélo reste sur le tablier
alors que le MNT descend de 10 m sous lui).

> Le Bluetooth (home trainer FTMS), la géolocalisation et le service worker PWA exigent
> **HTTPS**. En HTTP simple sur une IP locale, seule la simulation fonctionne : c'est le
> mode attendu pour tester les routes, le relief et les intersections.

## Écran de départ

1. Chercher une ville / un col (Nominatim), cliquer sur la carte, ou « Ma position ».
2. Régler le **rayon de chargement** (600 m à 2,5 km).
3. Facultatif : ouvrir l'onglet **Parcours** et choisir un **col connu** (Alpe d'Huez,
   Mont Ventoux, Tourmalet, Galibier…) ou un **parcours GPX téléchargé** (montre,
   Strava, Komoot…) — la trace est dessinée sur la carte, le départ se place sur son
   premier point et le cycliste suit la trace aux carrefours.
4. Cocher « Inverser le sens de départ » si besoin, puis **Démarrer la balade**.

La case « Inverser le sens de départ » vaut pour toute la balade : sans parcours,
le cycliste part dans l'autre sens sur la route de départ ; avec un parcours
chargé, la trace est retournée, le départ passe sur son dernier point et le
parcours est suivi dans l'autre sens ; avec une destination, il quitte sa route
par l'autre bout quand c'est permis, puis suit l'itinéraire.

Sur la carte de l'écran de départ, une **flèche verte** autour du point de départ
montre le sens dans lequel le vélo partira. Avec un parcours chargé, elle suit la
trace depuis son point de départ et se retourne avec la case (le départ passe à
l'autre bout). Sans parcours, elle suit la rue sous le point choisi, lue dans les
tuiles OSM que la balade réutilisera : la flèche montre le sens réel du vélo, et
la case « Inverser le sens de départ » la retourne. Avec une destination,
l'itinéraire choisit lui-même le sens : pas de flèche avant le chargement.

Les onglets **Parcours**, **Paramètres** et **Personnalisation** complètent l'accueil.

- **Parcours** : deux sous-onglets. **Cols** liste les parcours GPX intégrés (nom,
  longueur et pente moyenne) ; un toucher charge le col. **GPX téléchargés** permet de
  télécharger un fichier `.gpx` et liste les parcours déjà téléchargés, gardés sur
  l'appareil : un toucher les charge de nouveau pour une nouvelle balade. Chaque GPX
  téléchargé garde ses altitudes : elles donnent les pentes des routes qu'il suit, sur
  cette balade comme sur les **balades suivantes** sur ces mêmes routes, même sans
  parcours chargé. Un GPX **sans altitude** reste aussi dans la liste et se suit, mais
  n'impose aucune pente. Les **vingt derniers** GPX sont gardés.

- **Paramètres** : les mêmes réglages que le panneau ⚙ de la balade (qualité
graphique, caméra recul / hauteur / angle / champ de vision, ombres, bocage photo,
connexion home trainer), sans le téléchargement GPX. Les deux panneaux
partagent les mêmes valeurs : bouger un curseur ici le bouge aussi en balade.
La qualité graphique, les ombres et la case bocage photo sont **gardées sur
l'appareil** : elles reviennent à l'ouverture suivante.
L'onglet de l'accueil porte aussi la case **Consignes vocales** : c'est là qu'on
active le son avant de partir, sans chercher le 🔈 en roulant, et le choix est
**gardé sur l'appareil** comme le profil — inutile de le réactiver à chaque
ouverture.
- **Personnalisation** : le cycliste est montré en 3D sur une petite scène que
l'on fait tourner dans tous les sens au doigt (glisser, pincer pour approcher,
tourner deux doigts). Trois onglets :
  - **Cycliste** — les couleurs du **maillot**, du **cuissard**, des
    **chaussettes**, des **chaussures**, du **cadre** et de la **roue** (jante et
    rayons), la **hauteur de jante** (15 à 65 mm : de la jante plate de grimpeur à
    la jante profonde aéro), un **casque téléchargé** (`.glb`, ou `.gltf` avec
    textures incluses) qui remplace le casque dessiné et se cale sur la tête,
    des **lunettes téléchargées** (`.glb`/`.gltf`, ou une **photo JPG/PNG**
    détourée et posée devant les yeux) qui remplacent la paire dessinée, et un
    **maillot téléchargé** en deux images — **devant** et **dos**, avec son
    patron vierge à télécharger.
  - **Utilisateur** — le **poids**, la **taille**, le **FTP** et la **FC max**,
    **saisis au clavier** (la valeur s'applique en quittant le champ), et les
    **cinq zones de FC** qui en découlent ; un bouton reprend FTP, FC max et
    poids depuis intervals.icu quand la clé est déjà enregistrée.
  - **Dressing** — le placard : chaque maillot téléchargé pend à un **cintre**,
    une **image de chaussettes** peut y être téléchargée, et les **chaussures**
    sont posées sur l'étagère du bas dans leur couleur. Un clic sur un cintre
    **enfile** ce maillot (le cintre porte alors la mention « porté »), un clic
    sur les chaussettes ouvre leur image, un clic sur les chaussures ouvre leur
    couleur.

  Le profil est gardé sur l'appareil et s'applique au cycliste de la balade : la
  taille étire le corps et fait monter la selle et la tige de selle avec les
  hanches (les jambes restent à la bonne distance des pédales), le poids
  l'épaissit (section du torse, des bras et des jambes), sans toucher au vélo.

  La **tête** se règle aussi : **longueur des cheveux** (0 = rasé) et leur
  **couleur**, **barbe** (0 = rasé de près) et sa couleur, **lunettes** portées
  ou non avec leur couleur. Une couleur ou une longueur est repeinte sur place,
  sans reconstruire le cycliste.

Le **maillot téléchargé** se choisit en deux fichiers (PNG, JPEG ou WebP) :
**devant** et **dos**. Chaque image est peinte sur sa moitié du torse, la
couture retombant sur les flancs, et **les manches suivent un patron** : l'image
est lue comme un maillot posé à plat — le corps au milieu, une manche à chaque
bord. Le torse prend le milieu, chaque manche 3D prend la bande de son côté,
tournée d'un quart de tour (le bord de la manche du dessin tombe au bout du
bras) et repliée sur elle-même pour faire le tour du bras, puisque la photo ne
montre que le dessus de la manche. Le torse ne prend donc **que la partie
corps** du patron : la manche du dessin n'apparaît plus sur les flancs. Un
bouton **« Télécharger le patron vierge »** rend ce plan en PNG (corps au
centre, les deux manches dans les coins, coutures en pointillés) pour y peindre
le maillot avant de l'importer. **Rien à recadrer** : l'app détoure le fond toute seule (fond
uni ou quadrillage gris/blanc, lu sur le bord de l'image, jamais la couleur du
milieu), puis cadre le maillot sur ce qui reste.

Si le cadrage automatique ne tombe pas juste, un **patron** s'affiche sous les
images : le corps au centre, une manche par bord, avec les coutures en
pointillés. L'image détourée est posée dessus, et on la **fait glisser au doigt**
pour l'aligner sur le corps et les manches ; un **pincement à deux doigts** la
redimensionne. Le **cycliste de l'aperçu suit en même temps**, et l'onglet
**Devant / Dos** montre chaque face. Deux curseurs — **zoom** (jusqu'à 400 %) et
**hauteur** — font la même chose au doigt, et une case rend le fond quand on
préfère l'image telle quelle. Les images restent sur l'appareil (IndexedDB) et
suivent le cycliste de la balade.

Chaque **nouvelle image de devant** accroche un **nouveau maillot** au dressing
(les huit derniers sont gardés) : une image de dos complète le maillot porté.
Le cintre montre une **vignette détourée** du maillot, et un clic l'enfile ;
« Retirer ce maillot du dressing » le décroche et revient à la couleur du
maillot.

Rien n'est gardé à sa taille d'origine : chaque image est **réduite à 1024 px**
sur son grand côté et ré-encodée en WebP avant d'entrer dans le stockage du
téléphone (le panneau du torse ne fait que 512 px, et c'est ce que le zoom à
400 % peut encore exploiter). Mesuré sur huit maillots, devant et dos, avec des photos de 2,6 Mo :
**4,5 Mo** dans le navigateur au lieu de 42 Mo.

Les réglages restent fluides au doigt : une **couleur est repeinte sur place**
sans reconstruire le modèle, et la géométrie (taille, roue) n'est reconstruite
qu'au plus toutes les 70 ms, une fois les événements du curseur regroupés.
L'aperçu continue donc de tourner pendant qu'on fait glisser un curseur.

Le vélo roule sur la **surface visible de la chaussée** : les rubans de route sont
posés 22 cm au-dessus du MNT pour ne pas clignoter avec lui, et les roues sont
placées sur ce niveau-là, plus bas dans le terrain.

Le **casque dessiné** reprend celui de la photo fournie : coque blanche
brillante un peu allongée, ventilations fines sur le devant et larges sur les côtés et au-dessus
des tempes, liseré clair sur le bord et jugulaire noire à jonction
en Y avec sa boucle sous le menton.

Le coureur est dessiné d'une seule pièce du bassin aux épaules (profil de
révolution, maillot et cuissard sur la même silhouette), assis sur une selle,
les mains sur les cocottes ; le vélo reprend les cotes d'un vrai vélo de route
(empattement 0,99 m, bases 0,405 m, boîtier 27 cm, cadre compact à tige de selle
visible, cintre course à ruban noir, freins à disque, compteur déporté, plateau
et chaîne), les pédales restant à plat sous les chaussures. Le coureur se met
**en danseuse** dans les rampes (dès 2 %, entier à 5,5 %) et au sprint sur le
plat (dès 1,9 fois sa FTP, entier à 2,5 fois) : les hanches se lèvent (15 cm)
et avancent (15 cm) au-dessus du boîtier de pédalier, les fesses quittent la
selle, les bras restent au-dessus du guidon, le corps balance au rythme des
pédales et le vélo tangue avec lui. Plus il pousse, plus le buste se penche
vers l'avant et plus les coudes se plient ; au sprint, les mains descendent en
bas du guidon, les épaules s'abaissent vers le cintre et les coudes s'écartent
et reculent. Assis sur le plat, un effort appuyé sans sprint le met en position
aéro, buste bas vers l'avant, les coudes pliés vers le bas et l'arrière, les
mains sur les cocottes puis vers le bas du guidon. Il se rassoit sur le plat
sans effort, en descente, en roue libre ou à l'arrêt.

L'onglet **Connexions** relie **intervals.icu** avec une clé API personnelle et
ouvre son calendrier : la séance du jour, les autres jours de la semaine (◀ ▶,
« Aujourd'hui ») et le détail de chaque séance touchée. Toucher une séance
**structurée** la charge dans la balade : ses blocs, leur durée et leur puissance
cible s'affichent, et le message « Entraînement chargé dans la balade » le
confirme. Le programme démarre avec la balade (ou tout de suite si elle roule
déjà) et pilote la résistance, bloc par bloc. La clé est stockée dans
le navigateur de l'appareil et les requêtes partent directement du navigateur
vers intervals.icu (CORS autorisé) : aucun serveur intermédiaire. C'est la seule
connexion proposée : les services qui exigent un échange de jeton OAuth (Garmin
Connect, Strava) demandent un serveur qui garde le secret de l'application, ce
qu'une page statique ne peut pas faire.

Le chargement est annoncé étape par étape (Overpass → MNT → assemblage 3D). Sur
un téléphone, le panneau de départ défile tout seul jusqu'à la barre de chargement
dès que le téléchargement commence, pour voir la progression.\
En arrivant à 60 % du rayon, la zone suivante est automatiquement rechargée
(la distance et les statistiques sont conservées).

## Commandes

| Élément | Rôle |
| --- | --- |
| ⏸ / ▶ | démarre / met en pause la simulation |
| ⏹ | arrête (vitesse à zéro, compteurs conservés) |
| ＋ / − | ajuste la puissance (±15 W) |
| Braquet − / ＋ | change de **vitesse virtuelle** : 12 braquets, du plus souple au plus dur (aussi avec les touches + et −) ; la **cassette** sous les boutons montre le pignon engagé |
| ⚙ (barre du bas) | déplie / replie Puissance, Vitesse cible et Pente simulée — replié, le panneau reste une barre fine d'environ 100 px pour laisser voir les panneaux de direction |
| Puissance / Vitesse cible | pilotage libre en watts ou vitesse imposée |
| Pente simulée | ajoute −12 % … +15 % à la pente réelle (test des montées) |
| Panneau de direction | toucher le panneau posé au bord de la route voulue choisit cette direction (compteur « tout droit dans 2 s » au-dessus des flèches). Chaque panneau se tient au bord droit de sa route, hors chaussée : il ne masque plus la voie |
| ↰ ↑ ↱ | verrouille une direction pour tous les carrefours |
| Carte | panneau MapLibre synchronisé, repliable ; le bouton **Photo aérienne** passe au fond IGN BD ORTHO, **Plan OSM** revient au plan OpenStreetMap par défaut |
| Glisser un doigt | fait le tour du cycliste (à gauche / à droite) ; vers le haut monte la caméra, vers le bas la descend, en continu et dans tous les sens : le doigt n'est arrêté par aucun mur. La caméra descend jusqu'à la roue, et remonte jusqu'à la vue plongeante. En **vue guidon**, le même glissement vertical lève le regard vers le ciel ou le baisse vers la route devant la roue. La caméra vise loin devant, si bien que le cycliste occupe le bas de l'image et que la route reste visible. Un seul glissement d'un bord à l'autre suffit pour passer derrière lui à devant lui. Un tap reste un tap : les panneaux de direction se touchent toujours. |
| Pincement | deux doigts sur la vue 3D : les écarter rapproche la caméra du cycliste (les serrer l'éloigne), les tourner fait aussi le tour du cycliste. Le pincement garde le cycliste en vue, derrière comme devant. Au plus près, la caméra se décale sur la gauche pour laisser voir la route devant lui. Au plus près, un pincement qui continue d'écarter les doigts passe à la **vue guidon** ; un pincement qui les rapproche la quitte. Le bouton 🚲 fait la même chose. Dans cette vue, le nom de la rue est masqué. La caméra est **fixée au guidon** : quand le vélo vire, elle s'incline avec lui et l'horizon bascule ; dans une montée, elle se lève avec le cintre. Les deux doigts qui montent ensemble **lèvent la caméra**, ceux qui descendent la baissent : c'est le réglage « hauteur », sans ouvrir les réglages. |
| ⚙ | qualité graphique, caméra (recul / hauteur / angle / FOV), ombres, bocage photo, consignes vocales, téléchargement GPX, home trainer |
| Séance chargée | panneau sous les stats : nom, bloc en cours, puissance cible, temps restant, bloc suivant ; bouton **ERG** pour garder ou retirer le mode ERG ; ✕ retire l'entraînement. Le mode ERG se choisit aussi dans « Avant de partir » avant de démarrer |
| Profil cycliste | le poids entre dans la masse du modèle physique (cycliste + vélo + équipement) et dans l'épaisseur du corps, la taille dans ses proportions et dans la hauteur de selle, la hauteur de jante et les couleurs dans le modèle 3D ; le casque et le maillot téléchargés remplacent ceux qui sont dessinés |
| 🔈 | consignes vocales (annonce l'intersection, la direction par défaut, la direction du panneau touché, les blocs d'entraînement et, au départ d'un parcours GPX, sa distance totale) |

Le panneau d'entraînement montre le bloc en cours (`Bloc 2/8`), sa **puissance
cible** (une rampe affiche `238–250 W` et fait monter la résistance pendant le
bloc), le temps restant et le bloc suivant. La voix annonce chaque bloc au
démarrage (« Bloc 2 sur 8 : 8 minutes, de 238 à 250 watts, moyenne 244 watts »),
le bloc suivant **10 secondes avant la fin**, puis un décompte **3, 2, 1** avant
le changement. Pendant un entraînement, **la séance a la voix** : les annonces
de carrefour, de parcours GPX et le rappel de vitesse se taisent tant que le
programme est chargé, pour ne pas couper une consigne d'entraînement. Le programme est mis en pause avec les pédales. Pendant une
séance, le mode « vitesse imposée » est désactivé : c'est la puissance du bloc
qui commande la résistance (et, sur un home trainer FTMS, la cible ERG). Un
bouton **⏭** passe immédiatement au bloc suivant, et termine la séance sur le
dernier bloc ; le bloc écourté reste marqué comme incomplet dans le résumé.
Quand la séance est finie, la balade continue librement ; c'est en quittant la
balade (bouton ■ puis **Quitter la balade**) que le **résumé de la sortie**
s'affiche, avec la **carte du parcours effectué** et le détail des blocs.
Le **mode ERG** est allumé par défaut : la puissance cible du bloc tient la
résistance. Il se choisit avant de partir dans la fenêtre **« Avant de
partir »** dès qu'une séance est chargée depuis le calendrier (Activé /
Désactivé), puis se change en roulant avec le bouton **ERG** du panneau. Éteint,
la cible n'impose plus les watts et rend la main à la pente et au braquet :
elle reste affichée avec le bloc, le temps restant et le bloc suivant, et
l'entraînement continue (chrono, annonces, résumé avec la puissance réellement
produite). Sur un home trainer, la pente réelle et le braquet pilotent le
frein ; sans home trainer, la puissance libre ou le capteur de cadence pilote
le vélo. Le choix est retenu sur l'appareil.

Sans matériel, la **barre de simulation** suffit : puissance → vitesse → distance,
pente réelle prise en compte, cadence calculée par le **braquet virtuel** choisi.
Un bloc en watts affiche aussi sa **zone de FC estimée** (`≈ Z3 · 133–152 bpm`),
tirée du FTP et de la FC max : de quoi tenir la zone avec une montre, même sans
ceinture connectée à l'app. C'est une estimation, que la chaleur et la fatigue
peuvent décaler.

Un **capteur de cadence seul** suffit à faire avancer le vélo : les watts sont
déduits de la cadence (environ 235 W à 90 rpm, 104 W à 60) et du braquet, puis
la pente, le poids (cycliste + vélo) et l'air font le reste — plus vite on
tourne les jambes, plus on avance, et la même cadence va moins vite en montée.
La vitesse vient toujours du même modèle physique, avec ou sans home trainer :
le home trainer ne fournit que les watts mesurés et la cadence. Pour un ensemble
de 84 kg : 160 W donnent environ 28 km/h à plat et 10 km/h à 6 % ; 235 W donnent
33 km/h à plat et 14 km/h à 6 %. Sur un bloc **sans cible en
watts** (séance construite sur le cœur, au bpm), le capteur entraîne le vélo
comme en balade libre ; seuls les blocs en watts gardent la main. Un **home trainer connecté** garde
la priorité : sa cadence est celle affichée au HUD et celle des manivelles 3D,
même si un capteur de manivelle est appairé en plus ; ce dernier ne sert qu'en
secours, quand le trainer n'annonce pas de cadence. Sa **puissance mesurée**
est celle du HUD, de la vitesse et des moyennes : en séance, la cible du bloc
part au trainer en **ERG** (`0x05`) mais ne remplace jamais les watts réels.
La connexion FTMS demande le contrôle (`0x00`) et attend sa réponse, démarre
la machine (`0x07`) puis envoie une commande à la fois en attendant l'accusé
(`0x11` pour la pente, `0x05` pour l'ERG). La **pente réelle** est envoyée au
pourcentage vrai, avec le Crr (`0,0058`) et le Cw (`0,25 kg/m`) du modèle
physique : le frein ressenti correspond à la vitesse affichée. Pendant une
séance en **ERG**, c'est la puissance cible du bloc qui tient la résistance :
la pente et le braquet ne la changent pas. Le bouton **ERG** du panneau retire
ce mode quand on veut : le trainer repasse alors en pente (`0x11`) et suit le
braquet, la cible du bloc restant affichée comme objectif.

Le **braquet virtuel** (12 vitesses, de **1,0 à 4,5**, affichées `8/12` dans son
panneau en bas à gauche) se change avec **− / ＋** ou les **touches + et −**.
Une **cassette animée** sous les boutons montre le pignon engagé : il s'allume
et tourne, un repère glisse vers lui à chaque changement. La barre de
simulation s'efface dès qu'un home trainer ou un capteur de cadence est
connecté ; le braquet, lui, reste en place. Sans capteur de
cadence, il règle la cadence à la vitesse du moment : un grand braquet fait
tourner les jambes plus lentement. Avec un **capteur de cadence seul**, il règle
l'effort demandé à cadence donnée — monter de braquet pousse plus fort à la même
cadence, donc plus vite. Sur un **home trainer**, le braquet module le frein :
un braquet plus dur augmente la pente simulée et les résistances de roulement et
d'air, un braquet plus souple les réduit, à partir du **braquet de référence
(8/12, 2,54)** qui envoie la pente vraie ; sur le plat, un petit décalage de
pente rend le changement perceptible même si le trainer ignore Crr et Cw. Un **home trainer** qui mesure
puissance et cadence garde la main : ses chiffres restent ceux du vélo. Chaque
balade repart au braquet de référence, avec sept braquets plus souples pour les
cols et quatre plus durs pour la descente.

Pendant la balade, le panneau **⚙ Réglages** (et l'onglet **Paramètres** de
l'accueil) liste les trois capteurs — home trainer, cardio, cadence — pour les
reconnecter sans quitter la sortie. Une coupure Bluetooth remet le capteur sur
« Non connecté » et le signale ; sans capteur de cadence, la barre de
simulation revient et le vélo ne pédale plus tout seul.

Chaque chiffre du HUD porte **sa moyenne** en dessous (`moy.`), pondérée par le
temps passé : une longue montée compte comme une longue montée, pas comme une
seconde. Tout repart à zéro au départ de chaque balade.

Le bouton **■ en haut à droite** met la balade en pause et ouvre une feuille :
**Reprendre**, ou **Quitter la balade**. Quitter n'enlève rien : l'écran de
**résumé de la sortie** s'affiche, avec le **parcours sur une carte**, toutes
les statistiques (durée, distance, D+, vitesses, puissances et cadences
moyennes et maximales, fréquence cardiaque moyenne et maximale quand un
capteur cardio a mesuré la sortie, pente et altitude moyennes) et, si une séance était
chargée, le **détail bloc par bloc** : ce qui était demandé, le temps réellement
roulé et la puissance moyenne de chaque bloc, coché quand il est allé au bout.

Le résumé et l'historique dessinent aussi les **graphiques de la sortie** :
profil d'altitude coloré par la pente (vert dans le doux, jaune, orange, rouge
dans le raide), courbes de vitesse, de puissance, de cadence et de fréquence
cardiaque quand un capteur les a mesurées, et **temps passé par zones** de
puissance (d'après le FTP du profil) et de fréquence cardiaque (d'après la
FC max). Un doigt (ou la souris) promène un **curseur** commun sur les
graphiques : kilomètres, altitude, pente, heure, vitesse, watts, cadence et
bpm du point touché. Une sortie sans ceinture cardio n'affiche simplement pas
de courbe ni de zone de cœur.

Pendant un entraînement ou une balade, le bouton **⏱ Intervalle** déclenche un
intervalle : un appui l'ouvre, l'appui suivant le ferme et affiche sa durée, sa
puissance et sa distance. En **vue guidon**, il se trouve en bas à gauche, comme
la touche LAP d'un compteur Garmin ; en vue poursuite, il est sous les boutons
du haut. Dès qu'un intervalle démarre, un **cadre s'ouvre** : il se place dans
le panneau de l'entraînement chargé quand la séance est à l'écran, sinon dans
son propre panneau en haut à gauche. Il montre le **temps** écoulé et la
**puissance moyenne** en direct (la dernière puissance lue tient jusqu'à la fin,
même si le vélo n'a pas encore avancé de 5 m). À l'arrêt de l'intervalle, le
cadre **reste ouvert** avec les données finales et une croix **✕** pour le
fermer ; la fermeture ne retire rien du résumé ni de l'historique. Les
intervalles terminés sont listés dans le résumé (durée, distance,
puissance, cadence et fréquence cardiaque moyennes) et gardés avec la sortie
dans l'historique. Ils sont écrits comme **tours** dans les fichiers FIT et
TCX, avec les blocs de la séance : Garmin les affiche comme des laps, les
intervalles manuels marqués « intervalle ».

Fermer ce résumé quitte la balade, mais **elle n'est pas perdue** : l'écran
d'accueil affiche un bouton **« Reprendre la balade »** (distance et durée
restantes au compteur). Un toucher ouvre la fenêtre **« Reprendre la balade »** :
comme avant une balade, on y rebranche home trainer, cardio et capteur de
cadence, puis **Reprendre la balade** recharge la route au même endroit et remet
le chrono, la trace, le parcours ou la destination et la séance en cours au bloc
près. La balade en cours est **gardée sur le téléphone** toutes les 15 secondes
et dès que la page passe en arrière-plan : si Android Chrome ferme l'onglet,
le bouton **Reprendre la balade** revient à l'ouverture suivante. Démarrer une
nouvelle balade remplace celle qui était mise de côté.

Deux boutons écrivent la **sortie virtuelle « EnRoueLibre sortie virtuelle — lieu de départ »**
(par exemple « EnRoueLibre sortie virtuelle — Le Poiré »), avec la trace, l'altitude, la
fréquence cardiaque, la cadence et les watts point par point. Le lieu est celui du départ
choisi sur l'écran d'accueil ; pour « Ma position » ou un point touché sur la carte, le
village est lu autour du point par Nominatim, et à défaut le titre reste
« EnRoueLibre sortie virtuelle ».

- **« Télécharger pour Garmin (.fit — vélo virtuel) »** : un fichier **FIT**
  dont le sport est `cycling` et le sous-sport `virtual_activity` (58). Garmin
  Connect le classe tout seul en **Vélo virtuel**, avec l'icône et le type
  d'activité correspondants. Le titre complet est inscrit dans le message `sport`
  (nom du profil), dans `sport_profile_name` de la session et dans le nom du
  fichier (`EnRoueLibre sortie virtuelle — Lieu AAAA-MM-JJ HHMM.fit`). Chaque
  point porte la cadence (champ 4) et la fréquence cardiaque (champ 3) ; le tour
  et la session ont leurs moyennes et maxima (cadence 17/18 et 18/19, cœur 15/16
  et 16/17). Les intervalles manuels et les blocs de séance deviennent plusieurs
  messages `lap` consécutifs (intensité « intervalle » pour les intervalles
  manuels, « repos » pour les tours qui les entourent), et la session annonce
  leur nombre.
- **« Télécharger pour Garmin (.tcx) »** : un fichier **TCX** (Training Center
  Database v2). Le TCX ne sait pas décrire un type : `Sport` n'accepte que
  `Running`, `Biking` ou `Other`. Garmin Connect crée donc une activité
  **Vélo**, et le titre complet reste dans les **notes** et dans le nom du
  fichier ; le type se change à la main (⚙ → Modifier → Type d'activité). Chaque
  point porte `<HeartRateBpm>` et `<Cadence>`, et le tour porte
  `<AverageHeartRateBpm>`, `<MaximumHeartRateBpm>` et sa cadence moyenne. Un
  intervalle manuel ou un bloc de séance écrit un `<Lap>` par étape, avec sa
  piste, son intensité (`Active` ou `Resting`) et ses moyennes.

Les deux s'importent dans Garmin Connect par *Activités → Importer une
activité*.

**À puissance 0 — ou cadence 0 sans home trainer (sur un home trainer, c'est la
puissance mesurée qui décide) — le cycliste ne pédale plus** : les manivelles
s'arrêtent, les roues continuent. Arrêté (et au départ
de la balade), il **pose le pied droit au sol** et garde l'autre pied dans la
pédale ; dès que la cadence repart, il réenclenche et se remet en route. Le vélo roule alors sur
son élan, avec la seule topographie et le poids du cycliste (poids + vélo +
équipement) : il part en descente, meurt dans la montée, s'arrête sur le plat,
l'air et le frottement des pneus freinant le tout. C'est le moment où l'on
entend le **bruit de roue libre** : les cliquets du moyeu, de plus en plus
rapides — et de plus en plus forts — avec la vitesse, sur un souffle de roue.
Le son démarre au premier tap (règle des navigateurs) et se coupe à l'arrêt de
la balade ou quand la page passe en arrière-plan.

## Ce qui est réellement implémenté

- **Réseau routier réel** : requête Overpass (`out geom`), graphe construit sur les
  nœuds OSM partagés. Les routes sont des polylignes courbes, drapées sur le MNT.
- **Relief réel** : tuiles DEM Terrarium (AWS Open Data), zoom 15 (~3–5 m/pixel),
  interpolation bilinéaire. Pente calculée en temps réel le long du cap.
- **Vue satellite — photo aérienne sur le décor** (case « Vue satellite » dans ⚙,
  **activée par défaut**, choix gardé sur l'appareil pour la session suivante) :
  la photo aérienne ouverte du pays est drapée sur le relief en cinq couches
  alignées sur les coordonnées réelles — **z19** juste devant le cycliste (carré de
  192 m, ~0,19 m/pixel, toute la finesse native z19, texture 1024 px, rechargé tous
  les 110 m), **z18** autour de lui (384 m, ~0,37 m/pixel, texture 1024 px, rechargé
  tous les 200 m, au plus 25 tuiles : allégé pour le téléphone) pour un sol
  plus net entre le premier plan et la photo proche, **z17** autour de
  lui (1 km, ~0,8 m/pixel, texture 1280 px, rechargé tous les 330 m), **z16** pour la
  vallée et les premières pentes (3,2 km, ~2 m/pixel, texture 1536 px, rechargé tous
  les 520 m) et **z13** pour les massifs du fond (11,2 km, ~11 m/pixel, autour du
  relief lointain). Chaque carré s'estompe sur son bord dans la couche suivante : le
  sol reste net au premier plan et la finesse baisse par anneaux doux, sans bord de
  carré visible. Le shader lit la photo en repère direct (x, z), sans logarithme
  Mercator par pixel : ce calcul perdait ses décimales sur les GPU de téléphone (et
  en rendu logiciel) et faisait disparaître la photo rapprochée ou glisser les
  couches de dizaines de mètres ; l'écart avec la pose Mercator des tuiles reste
  sous le demi-pixel. Le filtrage anisotrope (16× au plus près et en z17, 8× en z18
  et en z16, 4× en z13) garde le sol lisible vu de biais. Ce sont les mêmes services que le bocage photo :
  IGN BD ORTHO en France, swisstopo en Suisse, PDOK aux Pays-Bas, PNOA en Espagne,
  basemap.at en Autriche, sans clé et avec CORS ouvert ; tous servent z16, z17, z18 et z19.
  Les tuiles manquantes restent transparentes et laissent voir les couleurs
  procédurales ; une photo chargée reste affichée jusqu'à ce que la suivante soit prête.
  **La chaussée porte la même photo** : les rubans de route échantillonnent les cinq
  couches aux mêmes coordonnées monde, avec les mêmes bords fondus et les mêmes gains
  que le terrain. Au plus près, la chaussée lit la photo z19 à 0,19 m/pixel et un
  léger renforcement de netteté (masque flou sur 1 texel) fait ressortir le marquage
  au sol : lignes, passages piétons, flèches. Sans photo, ils gardent leur couleur
  d'asphalte.
  **Panneaux lus sur le marquage** : à chaque nouvelle photo proche, un détecteur lit
  les lignes blanches devant chaque carrefour : une ligne continue en travers de la
  voie donne un panneau STOP sur cette approche, une ligne en pointillés un
  cédez-le-passage, et un losange de priorité est posé sur la route croisée non
  marquée ; les passages piétons, les flèches et les lignes de bord sont écartés. Les
  panneaux sont plantés au bord droit de la voie, avant la ligne, face au trafic.
  **Les arbres de la photo deviennent des arbres 3D** : à chaque nouveau calque z18,
  un détecteur de couronnes lit la photo (vert sombre, texture de feuillage, grille
  de 1 m) et plante un arbre à chaque couronne ronde, une file d'arbres tous les 12 m
  le long des rubans allongés (haies, lisières) et un semis dans les bosquets. Les
  prés sombres et lisses, l'eau et les bâtiments sont écartés, ainsi que les arbres
  déjà posés par OSM ; les couronnes d'un relevé précédent sont remplacées au suivant.
  Sans données LiDAR, un arbre photo dépasse à peine 6 m : la taille suit la couronne
  vue du ciel, plafonnée pour ne pas dominer les maisons ; avec le MNH LiDAR HD
  (ci-dessous), c'est la hauteur mesurée qui s'applique. Toutes les couronnes (feuillus, conifères, arbres
  de haie) sont faites de branches et de touffes de feuilles, avec une silhouette
  découpée au lieu d'une boule ou d'un cône lisse ; le conifère, qui montait jusqu'à
  17 m, garde la même hauteur qu'un feuillus.
  Crédits obligatoires : © IGN BD ORTHO®, © swisstopo, © Beeldmateriaal Nederland /
  PDOK, © IGN España PNOA, © basemap.at.
- **Ciel et brume** : dégradé, **halo et disque du soleil** à sa vraie position
  (heure, latitude, jour), **couche de nuages** procédurale animée dont la couverture
  suit la météo (14 % par temps clair, 55 % nuageux, 92 % couvert, 95 % pluie), et
  brume allégée pour que les montagnes habillées de photo restent lisibles. Le relief
  lointain reçoit en repli un grain procédural qui casse les aplats.
- **Décor issu d'OSM** : emprises de bâtiments extrudées (hauteur `height` /
  `building:levels`, sinon estimée), fenêtres procédurales par shader, portes,
  toits à deux pans sur les emprises à 4 sommets, zones d'eau, rivières, arbres
  (`natural=tree`) + forêts semées de façon déterministe. Couleurs du terrain selon
  `landuse`/`natural`, la pente et l'altitude. **Maison mesurée sur la photo** : le
  n° 22 route de Négreville, Le Poiré (Morville), absent d'OSM et de BD TOPO, est
  ajouté à la tuile de la carte avec son empreinte mesurée sur l'orthophoto IGN
  (`source:geometry=photo aérienne IGN`) et les couleurs relevées sur la photo (crépi
  pâle, toit en ardoise à quatre pans), si bien qu'il suit le même rendu que les
  autres maisons.
- **Hauteurs réelles des bâtiments et des arbres (MNH LiDAR HD)** : en France, les
  bâtiments (sauf les maisons vérifiées sur place et les églises) et les arbres 3D
  prennent leur hauteur réelle sur le modèle numérique de hauteur (MNH) issu du LiDAR
  HD de l'IGN (© IGN LiDAR HD). Le service WMS-R de l'IGN sert ce raster en flottants 32 bits bruts
  (`image/x-bil;bits=32`, couche `IGNF_LIDAR-HD_MNH_ELEVATION.ELEVATIONGRIDCOVERAGE.WGS84G`,
  licence ouverte, sans clé) : dalles de 0,01° (~1,1 × 0,75 km) échantillonnées tous
  les ~3 m, un disque de 850 m autour du cycliste relu tous les 550 m (~0,4 Mo par
  dalle, cache HTTP 21 jours, 24 dalles au plus en mémoire, ~10 Mo). Pour un bâtiment,
  la hauteur retenue est le maximum du MNH dans l'emprise, à 0,8 m des murs ; la
  hauteur des murs sous égout est ajustée pour que le faîtage (ou le toit plat) tombe
  à cette hauteur, sans changer la forme du toit. Pour un arbre, c'est le maximum du
  MNH sur sa couronne : les arbres OSM et de forêt prennent la taille mesurée, les
  arbres lus sur la photo gardent leur largeur et s'étirent en hauteur. Hors France,
  ou quand le MNH ne couvre pas l'emprise, les hauteurs OSM ou par défaut restent.
  Le relief (MNT) n'est pas modifié.
- **Murets, haies et clôtures** (`barrier=*`, `natural=tree_row`) : les voies `wall`,
  `retaining_wall`, `hedge`, `fence`, `guard_rail`… sont extrudées en volume le long du
  terrain (base enterrée, hauteur du tag `height` ou du type). Les alignements d'arbres
  (`natural=tree_row`), qui portent l'essentiel des haies de bord de route, sont rendus
  en haie basse (1,15 m) : le bocage apparaît donc beaucoup plus souvent. Un
  alignement d'arbres reçoit aussi de vrais arbres 3D le long de la haie, un tous
  les 8 m environ. Chaque
  tronçon est repoussé hors de la chaussée à partir de la largeur réelle de la route :
  un mur tracé sur l'axe ne traverse jamais la voie du cycliste. Les portails et
  barrières ponctuelles (`gate`, `bollard`…) sont rendus en mobilier (voir plus bas),
  jamais au milieu de la chaussée.
- **Bocage photo** (case « Bocage photo » dans ⚙, **désactivée par défaut**, choix
  gardé sur l'appareil pour la session suivante) : les photos aériennes ouvertes du
  pays sont lues en z18 (~0,5 à 0,8 m/pixel, sans clé, CORS ouvert) : IGN BD ORTHO en
  France, swisstopo en Suisse, PDOK aux Pays-Bas, PNOA en Espagne, basemap.at en
  Autriche. Le service est choisi selon la position ; ailleurs, un message dit
  qu'aucune photo n'est disponible et OSM reste seul. Les tuiles sont lues le long des
  routes chargées, à 500 m autour du cycliste et à nouveau tous les
  350 m parcourus (premier cercle de 250 m, affiché en premier). Une bande verte à texture, plus sombre qu'une prairie ensoleillée et
  à moins de 9,5 m de l'axe, devient une haie (≥ 10 m, hauteur 1,8 m) rendue par le même
  code que les haies OSM. Le reste du disque est aussi lu sur une grille de 1,5 m : toute
  ligne verte fine et longue (≥ 12 m, épaisseur médiane ≤ 4,5 m) qui ferme un champ ou
  un jardin, à plus de 11 m des routes, devient une haie de la même façon. Un bois, un
  bosquet ou une couronne d'arbre, trop épais, est écarté. **OSM reste prioritaire** : aucun
  point n'est analysé à moins de 10 m d'une haie, d'un mur ou d'une clôture déjà
  cartographiés, si bien qu'aucune haie n'est doublée. Les tuiles absentes (mer, bordure)
  sont ignorées sans casser les tronçons, et un échec réseau abandonne la lecture au lieu
  d'inventer des haies.
- **Parcours GPX importé** (écran de départ) : un fichier `.gpx` (trace `trkpt` ou
  route `rtept`, GPX 1.0/1.1) est lu sur l'appareil, sans envoi. Le départ se place
  sur son premier point (ou sur son dernier si « Inverser le sens de départ » est
  coché) et, à chaque carrefour, la branche dont la route reste la
  plus proche de la trace sur 180 m est prise automatiquement à la place du choix
  en 2 s. La trace est reprojetée à chaque rechargement de zone, le guidage reprend
  donc au bon endroit ; un message prévient au-delà de 40 m d'écart et la fin du
  parcours est détectée à 30 m du dernier point. **S'il quitte la trace**, les
  carrefours sont laissés au choix ; dès qu'il revient à moins de 20 m du parcours,
  le guidage se recale sur le point le plus proche (même derrière, après une boucle)
  et la trace redevient l'itinéraire suivi, avec l'annonce vocale « Parcours GPX
  retrouvé » si les consignes sont activées. Elle est dessinée en orange
  (départ vert, arrivée rouge) sur la carte de l'écran de départ comme sur la carte
  2D du roulage, où la partie déjà parcourue reste en vert.
- **Destination choisie et guidée** : dans l'onglet Balade, le champ « Destination »
  (recherche Nominatim) ou le bouton « Destination » puis un toucher sur la carte
  choisit le point à rejoindre, marqué d'un drapeau orange. Au départ, l'itinéraire
  le plus court est calculé sur le réseau routier chargé, en respectant les sens
  uniques OSM (`oneway=yes` et `oneway=-1`). Il est dessiné en orange sur la carte 2D
  du roulage, la distance restante s'affiche près du nom de la rue, et chaque carrefour
  est pris automatiquement par la branche de l'itinéraire (mêmes annonces vocales que
  le GPX : « Itinéraire : à droite sur… »). Si la destination dépasse la zone chargée,
  le guidage mène au point atteignable le plus proche et l'itinéraire est recalculé à
  chaque nouvelle zone, jusqu'à l'arrivée (« Destination atteinte »). Quitter la trace
  laisse les carrefours au choix ; le guidage reprend au retour sur la trace ou au
  recalcul de zone. Charger un GPX remplace la destination, et l'inverse. Le point
  choisi est ramené sur la route la plus proche ; dans la zone chargée, même un point
  éloigné des routes y est ramené, hors zone il faut une route à moins de 120 m.
- **Cols connus en GPX intégrés** : le sous-onglet **Cols** de l'onglet **Parcours**
  propose les montées des cols les plus réputés, du pied au sommet, avec l'altitude
  à chaque point (trace sur route réelle, altimétrie IGN RGE ALTI). Les fichiers
  `.gpx` sont servis avec l'app depuis `public/parcours/` ; choisir un col le charge
  comme un GPX importé (mêmes pentes, même guidage, mêmes rechargements de zone).
  La liste indique pour chacun la longueur et la pente moyenne.
- **GPX téléchargés** : le second sous-onglet de **Parcours** garde les parcours
  importés (les vingt derniers) et les montre avec leur nom et leur longueur. Le
  bouton ✎ à droite d'un parcours le renomme (le nouveau nom reste sur l'appareil).
  Un toucher sur un parcours le charge comme un GPX fraîchement importé ; ses altitudes
  sont déjà enregistrées et s'appliquent aux routes qu'il suit, sur cette balade
  et sur les suivantes. Chaque GPX téléchargé entre dans la liste, avec ou sans
  altitude ; la liste vit dans IndexedDB (le stockage du navigateur, là où sont
  déjà les maillots), et l'ancienne liste gardée dans le stockage local y est
  reprise une fois. Le bouton « Oublier les pentes GPX enregistrées » de
  l'onglet Paramètres efface cette liste.
- **Écran allumé pendant la balade** : le verrou d'écran (`Screen Wake Lock`) est
  repris au départ et à chaque retour dans l'application, avec ou sans parcours GPX,
  pour que le téléphone ne se mette pas en veille en roulant.
- **Mémoire du téléphone** : une seule grande vue 3D pendant la balade. La carte de
  l'écran de départ **reste affichée pendant le chargement** de la balade, puis elle
  est **fermée juste avant** que le décor 3D arrive (contexte WebGL, worker et tuiles
  libérés avant que la carte de la balade prenne le sien) ; elle est reconstruite au
  retour à l'accueil. L'aperçu du cycliste est **fermé au départ** puis reconstruit au
  retour. Le monde 3D est **libéré** sur le résumé et à la sortie de la balade, avant qu'une
  autre balade en construise un nouveau. Sur un écran dense, le lissage (MSAA) et
  la grande carte d'ombres sont coupés ; la carte de la balade garde 32 tuiles en
  cache et son rendu est plafonné à 2 pixels par point ; le relief garde 180
  dalles en mémoire au lieu de 260 ; la trace n'est redessinée sur la carte que
  toutes les 5 secondes et plus du tout quand la carte est repliée. Sur les très
  longues balades, le monde suit le coureur au lieu de garder toute la trace :
  dès qu'il s'est éloigné de 2 km du dernier nettoyage, les routes, bâtiments,
  arbres, haies et forêts laissés à plus de 3,5 à 4 km derrière lui sont retirés
  de la mémoire (données et géométrie 3D) et leurs tuiles sont relâchées. En y
  revenant, les tuiles sont reprises et ce décor est reconstruit.
- **Sortie GPX** : la trace réellement parcourue est enregistrée dès le départ (un point
  tous les 5 m, altitude du MNT, horodatage) et téléchargée en GPX 1.1 depuis ⚙
  (« Télécharger la sortie »), pour l'ouvrir dans un logiciel de cartographie ou de sport.
  Au-delà de 20 000 points, la trace est décimée par deux au lieu de perdre ses premiers
  kilomètres. Tout reste sur l'appareil : aucun envoi vers un serveur.
- **Cycliste** : vélo + coureur procéduraux, IK 2 os sur les pédales, roues et
  pédalier synchronisés à la distance, inclinaison en virage, assiette selon la pente,
  position en danseuse dans les rampes et sur les efforts appuyés.
- **Ponts** : les voies taguées `bridge=yes` reçoivent un tablier en béton (dalle,
garde-corps, culées et piles) tendu entre les altitudes des deux rives. Le
tablier se relève au-dessus de ce qu'il franchit — rivière, route ou voie
ferrée — pour garder un vrai passage en dessous. La route et le cycliste suivent
ce tablier, tandis que le terrain garde la rivière ou le fond de vallée en
dessous : plus de route qui plonge dans l'eau. Une route qui passe sous un pont
garde son propre niveau au lieu de monter sur le tablier. La rampe d'approche
monte jusqu'au joint de la culée, sans redescendre sous le bout du tablier ; une
bretelle qui rejoint l'approche à un carrefour ne coupe pas cette rampe
(pont de la D 902 sur la N 13 à Valognes).
- **Tunnels** : les ways taguées `tunnel=*` (`yes`, `building_passage`…) passent
  **sous la colline** au lieu de la gravir : le plancher du boyau est une ligne droite
  entre les altitudes des deux portails, le terrain garde le relief au-dessus, et un
  **boyau** (murs, plafond, trottoir) entoure la route pour que le cycliste roule
  dedans. Chaque extrémité ouverte porte un **portail** en pierre (deux piédroits, un
  linteau et un chapeau) qui laisse voir le trou noir du tunnel. Dès qu'on entre,
  l'éclairage baisse, le brouillard s'assombrit et l'exposition se réduit, puis tout
  revient à la sortie : l'obscurité monte progressivement sur 9 m après le portail, si
  bien qu'un petit passage garde toujours un portail en vue. Un tunnel coupé en
  plusieurs tronçons par OSM n'a qu'un portail par bout.
- **Voies ferrées** : les ways `railway=rail|light_rail|narrow_gauge|preserved|tram`
  sont dessinés (ballast, traverses, deux rails), et une voie taguée `bridge=yes`
  reçoit son propre tablier, surélevé au-dessus des routes, rivières ou autres
  voies qu'elle croise.
- **Mer, fleuves et rivières** : la mer est délimitée par les traits de côte
  `natural=coastline` et animée de vagues ; les terres basses derrière la côte
  (polders, marais) restent sèches. Les fleuves, rivières, ruisseaux et canaux
  sont dessinés à leur largeur réelle (ou selon leur type), et les berges
  taguées `waterway=riverbank` sont des surfaces d'eau.
- **Intersections** : nœuds de degré ≥ 3, options triées par écart de cap, panneaux
  3D flottants (un par direction) levés 45 m avant le carrefour ; **ce sont eux le
  choix** : un toucher sur un panneau prend sa route (raycasting), y compris avant
  la fenêtre de choix, qui s'ouvre au rythme de marche (~5 m). Le grand panneau de
  carrefour a été retiré, seul un compteur « tout droit dans 2 s » reste au-dessus
  des flèches ; reprise automatique « tout droit » après 2 s, transition en courbe
  de Bézier (pas de téléportation), ralentissement en virage serré.
- **Carte 2D** synchronisée : fond raster OpenStreetMap (sans clé), réseau chargé, intersections, trace
  parcourue, marqueur orienté.
- **Streaming** : chunks de terrain (320 m) construits/détruits autour du cycliste,
  cellules de décor (300 m) chargées/déchargées, LOD/résolution par preset.
- **Home trainer FTMS** : `src/trainer.ts` implémente Web Bluetooth (service `0x1826`,
  Indoor Bike Data `0x2AD2`, Control Point `0x2AD9`) : indications du Control Point,
  Request Control `0x00`, Start `0x07`, pente `0x11` (pente vraie, Crr et Cw du
  modèle, braquet virtuel en facteur) et ERG `0x05`, une commande à la fois avec
  sa réponse et la dernière valeur qui gagne. `tests/ftms-check.ts` rejoue le
  protocole contre un faux home trainer Bluetooth sans matériel : ordre Request
  Control `0x00` puis Start `0x07`, une commande à la fois, pente `0x11`,
  Crr/Cw, ERG `0x05`, retour à la pente et refus signalé.

## Limites assumées (non implémenté / à vérifier)

- **Android peut toujours fermer l'application** : le code de la page ne peut pas
  empêcher le système de tuer un onglet quand la mémoire manque, ni de couper
  l'accès au GPU (contexte WebGL perdu). Les fermetures de vues cachées, la
  libération du monde 3D et les caches plus petits réduisent la mémoire et la
  charge GPU pour que la balade tienne plus longtemps, et l'état de la balade est
  gardé sur le téléphone (toutes les 15 s et dès que la page passe en arrière-plan)
  pour la reprendre. La cause exacte d'une coupure sur un téléphone réel n'est pas
  vérifiable ici : ni téléphone, ni vrais capteurs Bluetooth dans l'environnement
  de développement.
- **FTMS à confirmer sur chaque home trainer** : le décodage des flags, la pente
  (`0x11`, bornée à ±20 %) et l'ERG (`0x05`) suivent la spécification et la réponse
  du Control Point est maintenant lue, mais chaque marque expose un sous-ensemble
  différent et le trainer ne connaît pas le poids du cycliste (il utilise le sien).
  Si un réglage est refusé, le message s'affiche dans les réglages ; la simulation
  reste le mode par défaut.
- **Mobilier routier** : murets, haies, clôtures et alignements d'arbres sont là,
  avec les **panneaux de priorité** (`highway=stop`, `give_way`, `priority`), les
  **feux tricolores** (`highway=traffic_signals`, poteau, tête et trois lentilles
  rouge-orange-vert face au trafic), les **panneaux de noms de rue** (nom OSM de
  la route, plaque bleue à chaque bout d'une rue bordée de bâtiments, plantée
  au bord de la chaussée, du côté droit du trafic qui la lit), les
  **lampadaires** (`highway=street_lamp`, bras tendu vers la chaussée), les
  **portails** (`barrier=gate`, `lift_gate`, `swing_gate`…) et les barrières
  ponctuelles (bornes, blocs). Un portail posé dans un mur ferme le trou laissé par
  les deux bouts de mur, et les extrémités des murs sont fermées. Un portail, une
  barrière levante, un bloc ou un cycle barrier posé sur la chaussée n'est pas dessiné :
  aucune barrière ne ferme la voie du cycliste. Les églises et monuments détaillés
  restent hors de ce calque. Un `barrier=*` posé sur l'axe d'une route est décalé au
  bas-côté (il peut donc s'écarter de la position OSM). Tout
  dépend de ce qui est cartographié : une rue sans `barrier=*` ni `natural=tree_row`
  reste nue, sauf si le calque « Bocage photo » est activé, qui ajoute aussi les haies de
  clôture des champs et des jardins visibles sur la photo.
- **Photo aérienne du décor : approximative et plate sur les pentes raides** : c'est
  une orthophoto prise de haut, posée sur le relief. Elle reste floue au-delà de
  quelques dizaines de mètres : ~0,19 m/pixel au plus près (photo aérienne z19,
  dégradée par la compression des tuiles), puis ~0,37 m/pixel en z18, ~0,8 m/pixel
  autour, 2 m/pixel à mi-distance et 11 m/pixel au fond ; sur les pentes raides elle s'étire vue de
  biais. L'alignement avec les routes et les bâtiments 3D dépend de la
  géolocalisation des données (quelques mètres d'écart possibles) : une route ou un
  toit photographié peut apparaître à côté de son équivalent 3D. La photo date de 2
  à 5 ans et ne montre ni la neige du jour ni la nuit (la neige et la teinte de
  saison s'appliquent par-dessus). Les pays hors des cinq services gardent le décor
  procédural. Coût réseau et mémoire : le calque z18 allégé demande au plus 25
  tuiles (16 à 49 avant) et une texture 1024² ; au total environ 150 à 190 tuiles au
  départ (~2–2,5 Mo), puis surtout les quelques tuiles nouvelles en bord de carré à
  chaque rechargement (110 m pour le proche, 200 m pour le z18, 330 m pour le
  suivant, 520 m pour l'intermédiaire, ~1,9 km pour le fond ; le cache HTTP du
  navigateur garde 21 jours les tuiles déjà lues), et environ 38 Mo de textures GPU
  (1024² ×3 + 1280² + 1536² avec mipmaps). Décochée, la case « Vue satellite » coupe
  ce calque : le sol, les routes et le relief lointain reprennent leurs couleurs
  procédurales, les chargements en cours sont annulés et plus aucune tuile photo n'est
  demandée ; les arbres, haies et panneaux lus sur la photo s'arrêtent aussi. Ce n'est pas
  la méthode de Panoroad : leur décor s'appuie sur un maillage du terrain issu de relevés
  LiDAR (laser) et sur des photos aériennes ; ici le relief reste le MNT public (moins
  fin), la photo est posée dessus, avec les bâtiments et les arbres construits à part.
- **Bocage photo : approximatif et à valider sur le terrain** : la détection lit une
  seule prise de vue (renouvelée tous les 2 à 5 ans), pose des haies de 1,8 m
  sans distinguer un roncier d'une haie taillée, peut manquer une haie basse et
  confondre un fossé très vert ou la lisière d'un bois avec une haie. Les limites de
  parcelles ne sont lues que si la photo montre une haie verte : un mur de pierre, une
  clôture ou un simple sillon ne sont pas détectés. Une ombre tombant
  sur l'accotement n'est pas prise pour la haie (le gris neutre est rejeté), mais une
  ombre de talus reste possible. Les seuils de couleur sont réglés sur les photos
  françaises : ailleurs la détection peut être moins juste, et les pays non couverts
  (France, Suisse, Pays-Bas, Espagne, Autriche seulement) restent sans calque photo.
- **Parcours GPX : il faut que le réseau routier d'OSM couvre la trace** : un sentier
  absent des données chargées, une voie privée ou un raccourci hors route ne peuvent
  pas être suivis — le carrefour est alors laissé au choix et un message le signale.
  Le guidage compare des géométries à 180 m, il ne recalcule pas d'itinéraire et ne
  connaît ni les sens uniques ni les interdictions ; une trace très dense est ramenée
  à 20 000 points. L'itinéraire vers une destination, lui, respecte les sens uniques
  pour son calcul, mais un choix manuel ou une trace GPX peut toujours prendre une rue
  à contresens.
- **Personnalisation : les données du cycliste sont approximatives** : la taille
  étire le corps depuis la selle et fait monter la selle avec les hanches (les
  mains restent sur le guidon et les pieds sur les pédales), le poids épaissit
  le torse, les bras et les jambes sans changer la position ni l'aérodynamique ;
  la taille de roue n'est plus réglée à la main (700 × 25 par défaut, elle donne
  le rayon dessiné, le développement de la cadence et la vitesse de rotation) et
  la géométrie du cadre reste fixe. L'aperçu 3D de l'accueil dessine une scène à
  part, qui ne sert qu'à voir le résultat avant de rouler.
- **Dressing : des images, pas des vêtements** : les maillots et les
chaussettes sont les images téléchargées ; les **chaussures** n'existent qu'en
**couleur**, et un clic ouvre leur sélecteur. Les chaussettes montent jusqu'à
**mi-mollet**, et l'image téléchargée est enroulée autour du mollet : une photo
de chaussette se voit sur les deux faces du tibia et peut être un peu étirée en
largeur. Un maillot mis de côté
reste sur son cintre mais n'est plus porté.
- **Maillot téléchargé : deux images, peintes sur le torse** : le devant et le
dos sont étirés sur leur moitié du corps, donc une photo très large se déforme
sur les flancs ; le torse ne prend que la **bande du corps** du patron, les
manches la **bande de leur bord** ; le zoom et la hauteur déplacent tout le
dessin d'un seul tenant, corps et manches ensemble, et le col garde la couleur
du maillot. Une photo de maillot **à plat** tombe juste ; sur un
mannequin, les bords sont les flancs du corps et les manches reprennent donc ce
tissu-là — le patron vierge évite de deviner.
Le détourage est **automatique** : il enlève les couleurs présentes sur
le bord de l'image, sauf celle du milieu. Une photo dont le maillot touche le
bord, ou dont le maillot est de la même couleur que le fond, peut donc perdre
un peu de tissu : il suffit alors de décocher « Détacher le fond » et de faire
glisser l'image sur le patron, ou de servir du zoom et de la hauteur, pour
recadrer à la main. Les images ne quittent pas l'appareil.
- **Casque téléchargé : glTF seulement, et calé sur la tête par sa boîte
  englobante** : les `.glb` sont les plus sûrs (un `.gltf` doit embarquer ses
  textures et son binaire), le modèle est mis à l'échelle de 23,5 cm et centré
  sur la tête, sans connaissance de son axe avant — d'où le bouton « Pivoter de
  180° » quand il regarde à l'envers. Les fichiers de plusieurs mégaoctets
  restent sur l'appareil (IndexedDB) et ne sont jamais envoyés.
- **Lunettes téléchargées : un modèle, ou une photo** : un `.glb`/`.gltf` est
  mis à l'échelle à 15 cm, centré devant les yeux, branches vers les oreilles,
  et le bouton « Pivoter de 180° » le retourne comme le casque. Une **photo**
  (JPG, PNG ou WebP, prise de face) est **détourée** comme un maillot et posée
  sur un panneau plat de 13,5 cm devant les yeux : elle se lit de face, s'efface
  de profil, et n'a pas de bouton de rotation. Les deux suivent la case
  **Lunettes** (la décocher les enlève) ; la couleur ne s'applique qu'à la paire
  dessinée, un modèle ou une photo garde ses propres couleurs. Une photo de
  lunettes **de face, sur fond uni** marche le mieux : le fond est retiré, et
  une monture de la couleur du fond peut disparaître.
- **Entraînement : les blocs viennent de `workout_doc` d'intervals.icu** : les
  pourcentages sont convertis avec le FTP renvoyé par l'API (`resolve=true`), les
  watts déjà résolus (`_power`) sont préférés, les répétitions (`reps`) et les rampes
  sont dépliées. Un bloc défini uniquement par une distance, ou un pourcentage sans
  FTP connu, reste « libre » (aucune résistance imposée) au lieu d'être deviné. La
  cible ERG (opcode FTMS `0x05`) pilote le home trainer, où la puissance mesurée
  reste celle affichée et moyennée ; sans home trainer, la puissance du bloc
  passe par la simulation. Le mode ERG se choisit dans « Avant de partir »
  avant de démarrer, puis avec le bouton **ERG** du panneau : retiré, la pente
  et le braquet repilotent la résistance (ou la puissance libre sans home
  trainer), la cible restant affichée. En ERG, la pente et le braquet ne
  changent pas la résistance. Les annonces vocales dépendent de la voix
  française installée sur le téléphone.
- **Connexions : intervals.icu seulement, et à valider avec une vraie clé** : l'appel
  (`GET /api/v1/athlete/0/events` en Basic `API_KEY:clé`) est vérifié côté CORS et
  côté code, mais pas encore avec une clé réelle ni sur un compte de production. Une
  clé révoquée ou un refus réseau affiche un message au lieu d'un calendrier vide.
  La clé est en clair dans le stockage local du navigateur : à retirer (« Oublier la
  clé ») sur un appareil partagé.
- **Écran allumé : le navigateur peut refuser** : `navigator.wakeLock` demande le
  HTTPS et peut être ignoré (mode économie d'énergie, politique d'entreprise, onglet
  en arrière-plan). L'application le redemande au retour, mais ne peut pas garantir
  l'écran allumé ; il n'y a pas de repli par vidéo silencieuse.
- **Ponts approximatifs** : profil tendu entre les altitudes des deux extrémités de
  la voie, avec des piles régulières et une surélévation lissée au-dessus de
  l'obstacle, sans câbles, arche ni courbure réelle ; une voie taguée `bridge=yes` qui
  déborde de l'ouvrage dans OSM donne un tablier trop long.
- **Tunnels approximatifs** : le plancher est une droite entre les deux portails (la
  vraie pente de la galerie n'est pas connue), et le boyau est un cadre simple (murs
  droits, plafond plat, sans arche ni éclairage propre). Le relief au-dessus reste
  celui du MNT : il peut manquer un peu de terre au ras d'un portail, où la colline
  est plus basse que le plafond, et un très long tunnel qui dépasse la zone chargée
  reçoit un portail provisoire au bord de la tuile. Le revêtement n'est pas changé et
  les véhicules ou piétons ne sont pas modélisés.
- **Sens uniques : choix libre en manuel** : l'itinéraire vers une destination
  respecte `oneway=yes` / `oneway=-1`, mais le choix libre à un carrefour et le
  guidage d'un GPX importé peuvent toujours prendre n'importe quelle branche (choix
  libre demandé dans le cahier des charges). Les ronds-points sont traités comme des
  intersections, sans logique de voie/anneau.
- **Façades simplifiées** : fenêtres procédurales (pas de photo-façade), pas de balcons,
  toits à deux pans uniquement sur les emprises à 4 sommets (le reste : toit plat).
- **Précision du relief** ~3–5 m horizontalement, quelques mètres verticalement :
  suffisant pour la pente, insuffisant pour du micro-relief.
- **Données OSM** : peuvent manquer (bâtiments absents, hauteurs inconnues). Le décor
  procédural prend le relais, il ne devine pas le bâti réel non cartographié.
- **Hauteurs LiDAR HD (MNH) : approximatives sur les petites emprises** : le MNH est
  lu au pas de ~3 m (le produit source est à 0,5 m) et ne donne pas la forme du toit.
  Une petite remise dont l'emprise OSM est décalée ou large de moins de 1,6 m peut ne
  montrer que du sol et garder sa hauteur par défaut ; un arbre voisin qui déborde sur
  une emprise peut la grandir. Les églises et les maisons vérifiées sur place gardent
  leurs hauteurs réglées. Le MNH de l'IGN ne couvre que la France ; ailleurs la
  réponse « nodata » est ignorée et les hauteurs habituelles restent.
- **Mobile** : optimisé pour (pixel ratio borné, chunks, instancing, culling, ombres
  optionnelles), mais non mesuré sur un appareil physique depuis cet environnement.

## Sources de données et APIs (aucune clé payante)

| Donnée | Source | Conditions |
| --- | --- | --- |
| Routes, bâtiments, occupation du sol | **API OSM `/api/0.6/map`** en primaire (rayon ≤ 1,5 km), **miroirs Overpass** en repli (`kumi.systems`, `overpass-api.de`, `private.coffee`, `openstreetmap.fr`) | pas de clé ; usage raisonnable |
| Relief | AWS Terrain Tiles (`elevation-tiles-prod`, Terrarium, SRTM) | Open Data, CORS ouvert |
| Hauteurs des bâtiments et des arbres (MNH LiDAR HD) | IGN WMS-R `IGNF_LIDAR-HD_MNH_ELEVATION.ELEVATIONGRIDCOVERAGE.WGS84G` (`data.geopf.fr/wms-r/wms`, format `image/x-bil;bits=32`, dalles de 0,01°) | sans clé, CORS ouvert ; Licence Ouverte Etalab ; France seulement |
| Photo aérienne du décor (terrain proche, vallée, montagnes) | mêmes services que le bocage : IGN BD ORTHO (France), swisstopo swissimage (Suisse), PDOK Actueel_ortho25 (Pays-Bas), PNOA (Espagne), basemap.at (Autriche) ; zoom 19 au plus près, 17 autour, 16 à mi-distance, 13 pour les massifs du fond | sans clé, CORS ouvert ; attributions « © IGN BD ORTHO® », « © swisstopo », « © Beeldmateriaal Nederland / PDOK », « © IGN España PNOA », « © basemap.at » ; France, Suisse, Pays-Bas, Espagne, Autriche seulement |
| Haies vues du ciel (calque optionnel) | IGN BD ORTHO (`data.geopf.fr`, France) ; swisstopo swissimage (Suisse) ; PDOK Actueel_ortho25 (Pays-Bas) ; PNOA (Espagne) ; basemap.at (Autriche), z18 | services ouverts sans clé, CORS ouvert ; attributions « © IGN BD ORTHO® », « © swisstopo », « © Beeldmateriaal Nederland / PDOK », « © IGN España PNOA », « © basemap.at » ; France, Suisse, Pays-Bas, Espagne, Autriche seulement |
| Fond de carte 2D | tuiles raster OpenStreetMap par défaut ; option **Photo aérienne** : IGN BD ORTHO (`data.geopf.fr`, couche `ORTHOIMAGERY.ORTHOPHOTOS`, zoom 19 max) | sans clé, attribution obligatoire ; politique d'usage OSM = trafic léger, prévoir ses propres tuiles pour un usage intensif (les fonds CARTO exigent désormais une clé) ; photo IGN sous licence ouverte Etalab 2.0, mention « © IGN BD ORTHO® », France seulement |
| Recherche de lieux | Nominatim | 1 requête/s max, User-Agent identifiable |

Pourquoi deux sources : l'API OSM répond en ~2 s (5 Mo de XML pour 1,2 km) mais
elle est limitée à 50 000 nœuds par requête et demande un usage modéré (une requête
par départ, pas de préchargement). Les miroirs Overpass sont plus souples mais
souvent saturés — constaté pendant le développement : `kumi.systems` et
`overpass-api.de` renvoyaient des timeouts/502, `openstreetmap.fr` réserve son
accès à des usages whitelistés. Le code essaie donc l'API OSM d'abord, puis les
miroirs, avec un délai de 40 s par miroir pour ne pas figer l'application.

Conséquence pratique : au-delà de 1,5 km de rayon, la disponibilité dépend
d'Overpass. Pour un usage réel ou public, héberger son propre Overpass (ou passer
par MapTiler, Stadia, Thunderforest — payants au-delà du quota gratuit) est la
bonne réponse ; seul `src/osm.ts` est à adapter.

## Architecture

```
index.html            écran de départ + HUD (markup statique, cible tactile ≥ 44 px)
src/main.ts           orchestration : chargement, boucle de jeu, reload de zone
src/config.ts         presets de qualité, constantes, sources de tuiles
src/bocage.ts         haies et limites de parcelles lues sur les photos aériennes par pays (calque optionnel, OSM prioritaire)
src/groundphoto.ts    photo aérienne drapée sur le terrain proche, la vallée et le relief lointain (tuiles z19, z18, z17, z16, z13)
src/geo.ts            projection locale (x=est, z=sud), caps, lissages
src/gpx.ts            trace de la sortie : échantillonnage par distance, export GPX (pur)
src/guide.ts          suivi d'un parcours GPX importé : choix de branche, sortie/retour (pur)
src/itinerary.ts      itinéraire vers une destination : plus court chemin, sens uniques (pur)
src/intervals.ts      calendrier intervals.icu : dates, semaine, séances, appel API (pur)
src/workout.ts        séance structurée : blocs, rampes, reps, cibles watts, lecteur + annonces (pur)
src/rider.ts          profil cycliste : poids, taille, FTP, FC max, zones, couleurs, stockage (pur)
src/helmet.ts         casque téléchargé : IndexedDB, lecture glTF (pur côté rendu)
src/jersey.ts         maillots téléchargés : dressing (IndexedDB), recadrage, retrait du fond, texture du torse
src/preview.ts        scène 3D de l'onglet Personnalisation (cycliste tournable)
src/elevation.ts      MNT Terrarium : tuiles, cache LRU, échantillonnage bilinéaire
src/height.ts         façade de hauteur partagée (terrain, routes, cycliste)
src/mnh.ts            hauteurs réelles MNH LiDAR HD (WMS-R IGN, flottants 32 bits) : bâtiments et arbres
src/osm.ts            Overpass (miroirs), parsing, recherche Nominatim
src/graph.ts          graphe routier, options d'intersection, projection au plus proche
src/landcover.ts      classification landuse/natural, point-dans-polygone
src/terrain.ts        chunks de terrain streamés + couleurs
src/polyline.ts       rééchantillonnage de polyligne partagé (routes, tabliers, murs)
src/roads3d.ts        rubans de route drapés sur le MNT + disques d'intersection
src/decks.ts          tabliers de pont : profil, largeur, hauteur en un point (pur)
src/barriers.ts       murets/haies/clôtures : styles, écart à la chaussée, extrusion (pur)
src/streetfurniture.ts panneaux de priorité, lampadaires, portails et barrières ponctuelles (pur)
src/roadsigns.ts      panneaux STOP, cédez-le-passage et priorité lus sur le marquage au sol (pur)
src/treephoto.ts      couronnes d'arbres lues sur la photo aérienne (pur)
src/extrahouses.ts    maison des voisins mesurée sur la photo (22 route de Négreville, pur)
src/bridges.ts        dalle et garde-corps des ponts (géométrie Three.js)
src/tunnels.ts        boyaux de tunnel : plancher tendu, portails, obscurité (pur)
src/tunnel3d.ts       géométrie Three.js des tunnels : murs, plafond, portails
src/details.ts        bâtiments (façades/toits/portes), arbres instanciés, eau, murs, mobilier routier
src/cyclist.ts        vélo + coureur, IK des jambes, animation
src/physics.ts        puissance / gravité / traînée, braquets, télémétrie
src/ride.ts           avancement, intersections, choix, virages lissés
src/scene3d.ts        scène Three.js, soleil, caméra poursuite, panneaux 3D
src/map2d.ts          MapLibre synchronisée (réseau, trace, parcours importé, marqueur)
public/maplibre/      copie du worker MapLibre 6 (indispensable : sans elle, Vite
                      casse le worker et aucun calque GeoJSON ne s'affiche)
src/ui.ts             HUD, barre de simulation repliable, réglages, onglets, calendrier
src/trainer.ts        FTMS Web Bluetooth (expérimental) + simulation
```

## Déploiement (GitHub Pages)

Le build de production est publié sur la branche `gh-pages`, servie en HTTPS par
GitHub Pages : <https://raymalherbe.github.io/Enrouelibre/>. Le HTTPS est
indispensable pour Web Bluetooth (home trainer FTMS) et la géolocalisation sur Android.

- `npm run build:pages` construit avec `--mode pages`, ce qui fixe la base d'URL à
  `/Enrouelibre/` (voir `vite.config.ts`) ; `npm run build` reste à la racine pour le
développement local.
- Mise à jour du site : `npm run build:pages`, puis publier le contenu de `dist/` sur
  la branche `gh-pages` (branche orpheline, fichier `.nojekyll` inclus).
- Côté GitHub : **Settings → Pages**, *Source* = *Deploy from a branch*, branche
  `gh-pages`, dossier `/ (root)`.

Variante automatique : un workflow GitHub Actions qui lance `npm run build:pages` et
publie `dist/` à chaque push sur `main`, avec *Source* = *GitHub Actions*. Il exige que
le jeton utilisé pour pousser le fichier de workflow ait la permission
*Workflows: Read and write*.

## Suite prévue

1. Valider le FTMS sur un vrai home trainer (le protocole est couvert par le faux
trainer de `tests/ftms-check.ts` ; restent la puissance, la cadence et la résistance
réelles à la pente).
2. Streamer le réseau routier en tuiles plutôt que par rayon, pour des sorties de 100 km.
3. Modes one-way : respecter les sens uniques aussi dans le choix libre et les GPX.
