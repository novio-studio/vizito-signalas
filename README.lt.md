<div align="center">

<!-- TODO(image): boto logotipas docs/assets/logo.png:
<img src="docs/assets/logo.png" alt="Vizito signalas logotipas" width="120" height="120">
-->

# Vizito signalas

**Pranešimas Telegram programėlėje, kai e.sveikata atsiranda laisvas laikas pas gydytoją. Nemokamai.**

[**Atidaryti botą**](https://t.me/VizitoSignalasBot) · [🇬🇧 English](README.md)

</div>

---

## Kas tai?

Laisvą laiką pas gydytoją e.sveikata dažnai tenka ieškoti daug kartų: kai kas nors atšaukia vizitą, laikas
vėl atsilaisvina, bet niekada nežinia, kada.

**Vizito signalas** ieško už jus. Tai pokalbių robotas (botas) Telegram programėlėje. Jūs pasakote, pas kokį
gydytoją, kur ir iki kada norite patekti, o botas kas 15 minučių patikrina e.sveikata ir parašo jums, kai
atsiranda tinkamas laisvas laikas.

<!-- TODO(image): pranešimo Telegram ekrano nuotrauka, docs/assets/digest.png -->

## Kaip pradėti

1. **Atidarykite botą** – paspauskite [t.me/VizitoSignalasBot](https://t.me/VizitoSignalasBot) ir Telegram
   programėlėje spauskite **Pradėti** (Start).
2. **Paspauskite „➕ Naujas stebėjimas“** ir atsakykite į kelis klausimus: kam ieškote vizito (suaugusiam ar
   vaikui), pas kokį gydytoją, kuriame mieste ar rajone, kurioje gydymo įstaigoje ir iki kada jums tinka.
3. **Laukite žinutės.** Kai atsiras laisvas laikas, gausite žinutę su mygtuku **„Registruotis“**. Jį
   paspaudę pateksite į e.sveikata, kur prisijungsite ir užsiregistruosite.

## Ką botas daro

- Ieško laisvų laikų pas pasirinktos specialybės gydytoją arba pas konkretų gydytoją.
- Leidžia pasirinkti vieną gydymo įstaigą arba bet kurią įstaigą jūsų mieste ar rajone.
- Kas 15 minučių patikrina, ar neatsirado laisvų laikų.
- Atsiunčia vieną žinutę su anksčiausiais laikais. Vėliau rašo tik tada, kai atsiranda dar ankstesnis laikas,
  todėl žinučių nebus per daug.
- Pažymi, jei vizitui reikia siuntimo arba jei vizitas mokamas.
- Kai baigiasi jūsų pasirinktas terminas, praneša ir pasiūlo stebėti dar mėnesį.
- Vienu metu galite turėti iki 3 stebėjimų. Juos galite pristabdyti, vėl įjungti arba ištrinti
  („📋 Mano stebėjimai“).

## Ko botas nedaro

- **Neregistruoja už jus.** Užsiregistruoti turite patys e.sveikata svetainėje.
- **Negarantuoja vizito.** Laisvą laiką gali užimti kitas žmogus, todėl verta registruotis kuo greičiau.
- **Neprašo jūsų prisijungimo duomenų.** Botas niekada neprašys e.sveikata slaptažodžio, asmens kodo ar
  banko duomenų. Jei kas nors jų prašo boto vardu – tai ne mes.

## Privatumas paprastai

- Botas žino tik jūsų Telegram pokalbio numerį ir tai, ko ieškote (gydytoją ar specialybę, vietą ir datą).
- Botas **nežino** jūsų vardo, asmens kodo ir nemato jūsų e.sveikata duomenų.
- Duomenys laikomi Cloudflare serveriuose, naudojami tik pranešimams siųsti ir niekam neparduodami ar
  neperduodami.
- Pasibaigę stebėjimai ištrinami po 30 dienų.
- Norėdami ištrinti viską, parašykite botui **/delete**. Jei užblokuosite botą, jūsų duomenys taip pat bus
  ištrinti.

Išsamiau (angliškai): [docs/privacy.md](docs/privacy.md).

## Dažni klausimai

**Ar tai nemokama?**
Taip, visiškai nemokama. Nieko mokėti nereikės.

**Ar tai saugu?**
Taip. Botas tik skaito viešą informaciją apie laisvus laikus – tą pačią, kurią e.sveikata svetainėje gali
matyti bet kas be prisijungimo. Botui nereikia jūsų slaptažodžių ar asmens kodo. Programos kodas yra viešas,
todėl bet kas gali patikrinti, ką jis daro.

**Kaip ištrinti savo duomenis?**
Parašykite botui **/delete** ir patvirtinkite. Bus ištrinti visi jūsų stebėjimai ir duomenys, o botas jums
daugiau nerašys. Vieną stebėjimą galite ištrinti per „📋 Mano stebėjimai“ → „🗑 Ištrinti“.

**Neturiu Telegram. Kaip jį įsidiegti?**
Telegram – nemokama žinučių programėlė, panaši į Messenger ar WhatsApp.

1. Telefone atidarykite **App Store** (iPhone) arba **Google Play** (Android).
2. Paieškoje parašykite **Telegram** ir įdiekite programėlę.
3. Atidarykite ją, įveskite savo telefono numerį ir įrašykite patvirtinimo kodą, kurį
   gausite (dažniausiai SMS žinute).
4. Grįžkite čia ir paspauskite [t.me/VizitoSignalasBot](https://t.me/VizitoSignalasBot) – botas atsidarys
   Telegram programėlėje.

Jei sunku – paprašykite artimųjų pagalbos, užtruks tik kelias minutes.

**Kaip dažnai botas tikrina?**
Kas 15 minučių. Jei laisvas laikas atsiranda ir greitai dingsta, botas jo gali nespėti pamatyti.

**Ar galiu ieškoti vizito vaikui?**
Taip. Pirmame žingsnyje pasirinkite „🧒 Vaikui“.

## Svarbu

Vizito signalas – **neoficialus**, savarankiškas projektas. Jis nėra susijęs su e.sveikata, Registrų centru ar
Sveikatos apsaugos ministerija ir jų nėra patvirtintas. Botas tik skaito viešai prieinamus laisvų laikų
duomenis. Užsiregistruojate patys e.sveikata svetainėje.

---

Programuotojams ir norintiems botą paleisti patiems – techninė informacija angliškai: [README.md](README.md).

<div align="center">
<sub>Sukurta su rūpesčiu – Novio</sub>
</div>
