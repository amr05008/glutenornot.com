import { describe, it, expect } from 'vitest';
import {
  decideFastPath,
  fastPathGate,
  blocksFastPathSafe,
  isGlutenFamilyTag,
} from '../../../api/barcode.js';
import { JEV_QUESTIONS, JEV_DANGER } from '../../../api/_jev.js';
import { JEV_BAKEOFF } from '../fixtures/jev-bakeoff-records.js';

// Every question clear, the text a complete ingredient list.
const CLEAR = Object.fromEntries(Object.keys(JEV_QUESTIONS).map((k) => [k, 0.02]));
CLEAR.is_ingredient_list = 0.97;
CLEAR.looks_complete = 0.95;
const scores = (over = {}) => ({ ...CLEAR, ...over });
const WHEAT = scores({ wheat: 0.99 });

const off = (over = {}) => ({
  source: 'openfoodfacts',
  ingredients_text: 'rice, water, sea salt.',
  allergens_tags: [],
  traces_tags: [],
  labels_tags: [],
  ...over,
});

describe('decideFastPath: the settled verdicts', () => {
  it('settles a clean, complete list safe, with the templated result', () => {
    const d = decideFastPath(off(), CLEAR);
    expect(d).toEqual({
      settled: true,
      via: 'safe',
      result: {
        mode: 'label',
        verdict: 'safe',
        flagged_ingredients: [],
        allergen_warnings: [],
        explanation: "No gluten ingredients are listed, and there's no warning that it may contain gluten.",
        confidence: 'medium',
        engine: 'jev',
      },
    });
  });

  it('settles a listed gluten grain unsafe, naming it (T2: high confidence)', () => {
    const d = decideFastPath(off({ ingredients_text: 'enriched wheat flour, sugar, salt.' }), WHEAT);
    expect(d).toEqual({
      settled: true,
      via: 'unsafe',
      result: {
        mode: 'label',
        verdict: 'unsafe',
        flagged_ingredients: ['wheat'],
        allergen_warnings: [],
        explanation: 'This product lists wheat, which contains gluten.',
        confidence: 'high',
        engine: 'jev',
      },
    });
  });

  it.each([
    ['farine de blé, sucre, sel.', 'blé (wheat)'],
    ['Weizenmehl, Zucker, Salz.', 'weizenmehl (wheat)'],
    ['tarwebloem, suiker, zout.', 'tarwebloem (wheat)'],
    ['harina de trigo, azúcar, sal.', 'trigo (wheat)'],
    ['farina di frumento, zucchero, sale.', 'frumento (wheat)'],
    ['farinha de trigo, açúcar.', 'trigo (wheat)'],
    ['Roggenmehl, Wasser, Salz.', 'roggenmehl (rye)'],
    ['flocons d\'orge, sucre.', 'orge (barley)'],
    ['sémola de trigo duro, agua.', 'sémola (semolina)'],
    ['ENRICHED WHEAT FLOUR, SUGAR.', 'wheat'],
    ['orzo, olive oil, salt.', 'orzo'],
  ])('names the grain in the app\'s "original (english)" style: %s', (text, flagged) => {
    const d = decideFastPath(off({ ingredients_text: text }), scores({ wheat: 0.99, barley: 0.99, rye: 0.99 }));
    expect(d.result.verdict).toBe('unsafe');
    expect(d.result.flagged_ingredients).toEqual([flagged]);
    expect(d.result.explanation).toBe(`This product lists ${flagged}, which contains gluten.`);
  });

  it('prefers a specific grain over farina, which is only "flour" in Italian', () => {
    const d = decideFastPath(off({ ingredients_text: 'farina di grano, farina di frumento.' }), WHEAT);
    expect(d.result.flagged_ingredients).toEqual(['frumento (wheat)']);
  });

  it('settles on any gluten-source question, not just wheat', () => {
    expect(decideFastPath(off({ ingredients_text: 'barley malt extract, rice.' }), scores({ barley: 0.95 })).result.verdict).toBe('unsafe');
    expect(decideFastPath(off({ ingredients_text: 'rye flour, water.' }), scores({ rye: 0.9 })).result.verdict).toBe('unsafe');
    expect(decideFastPath(off({ ingredients_text: 'seitan, soy.' }), scores({ other_source: 0.9 })).result.verdict).toBe('unsafe');
  });

  it('does not let a gluten allergen tag block unsafe (OFF tags nearly every wheat product en:gluten)', () => {
    const d = decideFastPath(off({ ingredients_text: 'wheat flour, salt.', allergens_tags: ['en:gluten'] }), WHEAT);
    expect(d.result.verdict).toBe('unsafe');
  });
});

describe('decideFastPath: thresholds', () => {
  const wheatText = off({ ingredients_text: 'wheat flour, salt.' });

  it('counts a source question at exactly 0.5 as present, below it as absent', () => {
    expect(decideFastPath(wheatText, scores({ wheat: 0.5 })).via).toBe('unsafe');
    expect(decideFastPath(wheatText, scores({ wheat: 0.49 })).settled).toBe(false);
  });

  it('lets a may-contain score of 0.5 or more block unsafe (the grain may be inside the warning)', () => {
    const text = off({ ingredients_text: 'sugar, cocoa butter. May contain wheat.' });
    expect(decideFastPath(text, scores({ wheat: 0.8, may_contain: 0.5 })).settled).toBe(false);
    expect(decideFastPath(text, scores({ wheat: 0.8, may_contain: 0.49 })).via).toBe('unsafe');
  });

  it.each(JEV_DANGER)('blocks safe when %s is 0.2 or more, and not at 0.19', (name) => {
    expect(decideFastPath(off(), scores({ [name]: 0.2 }))).toEqual({ settled: false, via: 'not_clear' });
    expect(decideFastPath(off(), scores({ [name]: 0.19 })).via).toBe('safe');
  });

  it('needs both list-quality scores at 0.8 or more for safe', () => {
    expect(decideFastPath(off(), scores({ is_ingredient_list: 0.79 }))).toEqual({ settled: false, via: 'list_quality' });
    expect(decideFastPath(off(), scores({ looks_complete: 0.79 }))).toEqual({ settled: false, via: 'list_quality' });
    expect(decideFastPath(off(), scores({ is_ingredient_list: 0.8, looks_complete: 0.8 })).via).toBe('safe');
  });

  it('never needs list quality for unsafe: a cut can hide gluten, not remove a listed grain', () => {
    const d = decideFastPath(off({ ingredients_text: 'wheat flour, sugar, CO' }), scores({ wheat: 0.99, looks_complete: 0.05 }));
    expect(d.via).toBe('unsafe');
  });
});

describe('decideFastPath: neither signal alone settles anything', () => {
  it('Jev alone never settles unsafe: the grain pattern must name it too', () => {
    // "Hartweizengrieß" (durum semolina): Jev knows it's wheat, the pattern
    // doesn't match mid-word, so no unsafe. (The safe-side belt names it.)
    const d = decideFastPath(off({ ingredients_text: 'Hartweizengrieß, Wasser.' }), WHEAT);
    expect(d).toEqual({ settled: false, via: 'pattern_match' });
    // Polish "pszenna" (wheat) isn't in the pattern either: no unsafe (the belt names it).
    expect(decideFastPath(off({ ingredients_text: 'mąka pszenna, woda, sól.' }), WHEAT)).toEqual({ settled: false, via: 'pattern_match' });
  });

  it('the pattern alone never settles unsafe, and any match blocks safe', () => {
    const d = decideFastPath(off({ ingredients_text: 'semoule de riz, eau, sel.' }), CLEAR);
    expect(d).toEqual({ settled: false, via: 'pattern_match' });
  });

  it('maltodextrin is not a pattern match (malt is matched whole)', () => {
    expect(decideFastPath(off({ ingredients_text: 'maltodextrin, rice flour, salt.' }), CLEAR).via).toBe('safe');
  });

  it('buckwheat is not a pattern match', () => {
    expect(decideFastPath(off({ ingredients_text: 'buckwheat flour, water, salt.' }), CLEAR).via).toBe('safe');
  });
});

describe('decideFastPath: T3, a wheat-derived glucose syrup or dextrose falls through', () => {
  it.each([
    'glucose syrup (wheat), sugar, cocoa butter.',
    'wheat glucose syrup, sugar.',
    'dextrose (wheat), salt.',
    'sirop de glucose de blé, sucre.',
    'dextrose de blé et maïs, sel.',
    'Glukosesirup (Weizen), Zucker.',
    'Weizenglukosesirup, Zucker.',
    'glucosestroop (tarwe), suiker.',
    'jarabe de glucosa de trigo, azúcar.',
    'sciroppo di glucosio di frumento, zucchero.',
    'destrosio di frumento, sale.',
    'xarope de glicose de trigo, açúcar.',
  ])('%s', (text) => {
    expect(decideFastPath(off({ ingredients_text: text }), WHEAT)).toEqual({ settled: false, via: 'wheat_sugar' });
  });

  it('still settles unsafe on a real grain next to a wheat sugar, naming the real one', () => {
    const d = decideFastPath(off({ ingredients_text: 'glucose syrup (wheat), wheat flour, sugar.' }), WHEAT);
    expect(d.via).toBe('unsafe');
    expect(d.result.flagged_ingredients).toEqual(['wheat']);
  });

  it('errs toward falling through when a grain and a sugar share one ingredient entry', () => {
    const d = decideFastPath(off({ ingredients_text: 'farine de blé et sirop de glucose, sel.' }), WHEAT);
    expect(d).toEqual({ settled: false, via: 'wheat_sugar' });
  });

  it('a wheat sugar still blocks safe when Jev scores it clear', () => {
    expect(decideFastPath(off({ ingredients_text: 'glucose syrup (wheat), sugar.' }), CLEAR)).toEqual({ settled: false, via: 'pattern_match' });
  });
});

describe('decideFastPath: the multilingual gluten-tag check blocks safe', () => {
  it('blocks on en:gluten in allergens or traces', () => {
    expect(decideFastPath(off({ traces_tags: ['en:gluten'] }), CLEAR)).toEqual({ settled: false, via: 'gluten_tag' });
  });

  it.each(JEV_BAKEOFF.missedTagForms.map((t) => [t.tag, t.field]))(
    'blocks on %s (%s), a form the shared isGlutenFamilyTag misses',
    (tag, field) => {
      expect(isGlutenFamilyTag(tag)).toBe(false);
      expect(blocksFastPathSafe(tag)).toBe(true);
      expect(decideFastPath(off({ [field]: [tag] }), CLEAR)).toEqual({ settled: false, via: 'gluten_tag' });
    }
  );

  it.each(['en:Gluten', 'hu:glutén', 'es:glúten', 'de:glutenhaltig', 'fi:gluteeni', 'en:wheat', 'en:spelt', 'de:dinkel', 'en:oats', 'de:hafer', 'fr:avoine'])(
    'blocks on %s',
    (tag) => {
      expect(blocksFastPathSafe(tag)).toBe(true);
    }
  );

  it.each([
    'en:milk', 'en:eggs', 'en:nuts', 'en:peanuts', 'en:soybeans', 'en:sesame-seeds', 'en:celery', 'en:mustard',
    'en:lupin', 'en:fish', 'en:crustaceans', 'en:molluscs', 'en:sulphur-dioxide-and-sulphites', 'en:none',
    'en:apple', 'en:orange', 'en:banana', 'en:gelatin',
  ])('lets %s through: an allowlisted id that is not a gluten source', (tag) => {
    expect(blocksFastPathSafe(tag)).toBe(false);
    expect(decideFastPath(off({ traces_tags: [tag], allergens_tags: [tag] }), CLEAR).via).toBe('safe');
  });
});

describe('decideFastPath: the tag check fails closed (grill, 2026-09-24)', () => {
  // Jev reads only the ingredient text, so a tag is the code's call alone: any
  // tag not on the allowlist blocks safe. Each of these settled safe under the
  // first cut's gluten denylist; fr:Cereali, nl:Granen and "Et produits à base
  // de ces céréales" are in the bake-off's real sample.
  it.each([
    'fr:Cereali', 'nl:Granen', 'de:Getreide', 'en:cereals', 'es:cereales', 'fr:céréales',
    'fr:Et produits à base de ces céréales', 'pl:pszenica', 'sv:vete', 'da:hvede', 'fi:vehnä',
    'cs:pšenice', 'ru:пшеница', 'ja:小麦', 'de:Hartweizengrieß', 'de:Dinkelmehl', 'de:Malzextrakt',
    'fr:ble', 'fr:epeautre', 'en:buckwheat', 'es:Puede contener trazas de frutos secos soja y sésamo.',
  ])('blocks safe on %s, as a trace or an allergen', (tag) => {
    expect(blocksFastPathSafe(tag)).toBe(true);
    expect(decideFastPath(off({ traces_tags: [tag] }), CLEAR).settled).toBe(false);
    expect(decideFastPath(off({ allergens_tags: [tag] }), CLEAR).settled).toBe(false);
  });

  it('names a recognized gluten form gluten_tag and anything else unknown_tag', () => {
    expect(decideFastPath(off({ traces_tags: ['en:Glutine'] }), CLEAR).via).toBe('gluten_tag');
    expect(decideFastPath(off({ traces_tags: ['fr:Cereali'] }), CLEAR).via).toBe('unknown_tag');
    expect(decideFastPath(off({ traces_tags: ['fr:Cereali', 'en:gluten'] }), CLEAR).via).toBe('gluten_tag');
  });

  it('is case-sensitive on the allowlist: a crowd-typed form is unknown', () => {
    expect(blocksFastPathSafe('en:Milk')).toBe(true);
    expect(blocksFastPathSafe('fr:lait')).toBe(true);
  });

  it('blocks on a tag that is not a string', () => {
    expect(blocksFastPathSafe(null)).toBe(true);
    expect(blocksFastPathSafe(42)).toBe(true);
  });

  it('still never blocks unsafe', () => {
    const d = decideFastPath(off({ ingredients_text: 'wheat flour, salt.', traces_tags: ['fr:Cereali'] }), WHEAT);
    expect(d.via).toBe('unsafe');
  });
});

describe('decideFastPath: word belts on the text side of safe (grill, 2026-09-24)', () => {
  // Jev alone would decide these; each one gets a deterministic belt too.
  // None of the 173 safes in the bake-off replay trips one.
  it.each([
    ['plain oats', 'whole grain oats, honey, sea salt.'],
    ['a gluten word', 'Zucker, Kakaobutter. Kann Spuren von Gluten enthalten.'],
    ['a gluten word, accented', 'azúcar, cacao. Puede contener glúten.'],
    ['a cereal word', 'sugar, cocoa butter. May contain other cereals.'],
    ['a cereal word (fr)', 'sucre, beurre de cacao. Traces de céréales.'],
    ['a compound grain (durum)', 'Hartweizengrieß, Wasser.'],
    ['a compound grain (spelt)', 'Dinkelmehl, Wasser, Salz.'],
    ['a compound grain (whole wheat)', 'Vollkornweizenmehl, Wasser, Hefe.'],
    ['a compound grain (malt)', 'Malzextrakt, Zucker.'],
    ['malted', 'sugar, malted milk powder, cocoa.'],
    ['a compound grain (nl malt)', 'moutextract, suiker.'],
    ['teriyaki', 'tofu, teriyaki sauce, sesame seeds.'],
    ['blé without its accent', 'farine de ble, sucre, sel.'],
    ['épeautre without its accent', 'farine d\'epeautre, eau.'],
    ['épeautre, decomposed Unicode', 'farine d\'e\u0301peautre, eau.'],
    ['blé, decomposed Unicode', 'farine de ble\u0301, sucre.'],
    ['wholewheat', 'wholewheat flour, water, yeast.'],
    ['wheatgerm', 'oil, wheatgerm, salt.'],
    ['maltextract', 'sugar, maltextract, cocoa.'],
    ['barleymalt', 'water, barleymalt syrup.'],
    ['oatmilk', 'oatmilk, cocoa, sugar.'],
    ['Finnish oats (kaura)', 'kaurahiutale, vesi, suola.'],
    ['Nordic oats (havre)', 'havre, vatten, salt.'],
    ['Polish wheat (pszenna)', 'mąka pszenna, woda, sól.'],
    ['Polish spelt (orkisz)', 'mąka orkiszowa, woda.'],
    ['Swedish wheat (vete)', 'vete, vatten, salt.'],
    ['Danish wheat (hvede)', 'hvedemel, vand, salt.'],
    ['Finnish wheat (vehnä)', 'vehnäjauho, vesi.'],
    ['noodles', 'vegetables, noodles, soy.'],
    ['breadcrumbs', 'chicken breast, breadcrumbs, oil.'],
    ['panko', 'shrimp, panko, oil.'],
    ['Paniermehl', 'Kartoffeln, Paniermehl, Öl.'],
    ['chapelure', 'poisson, chapelure, huile.'],
    ['freekeh', 'freekeh, olive oil, salt.'],
    ['Grünkern', 'Grünkern, Wasser, Salz.'],
  ])('%s blocks safe', (_, text) => {
    expect(decideFastPath(off({ ingredients_text: text }), CLEAR)).toEqual({ settled: false, via: 'pattern_match' });
  });

  it.each([
    'moutarde, vinaigre, sel.',
    'Buchweizenmehl, Wasser, Salz.',
    'buckwheat flour, water.',
    'maltodextrin, rice flour, salt.',
    'sugar, maltitol, cocoa butter.',
    'pasta de cacao, azúcar.',
    'grano saraceno, acqua.',
    'rice, water, sea salt.',
  ])('%s still settles safe', (text) => {
    expect(decideFastPath(off({ ingredients_text: text }), CLEAR).via).toBe('safe');
  });
});

describe('decideFastPath: a meat or poultry product name blocks safe (Stage 2 precondition)', () => {
  // Jev and the rule read only the list; Claude also reads the name. A meat
  // product whose list doesn't name the meat is Claude's undeclared_source.
  const BROTH = 'water, salt, natural flavor, carrot juice concentrate, onion juice concentrate.';
  const named = (product_name, over = {}) => off({ product_name, ingredients_text: BROTH, ...over });

  it('holds a clean list for Claude when the name is meat, under its own via', () => {
    expect(decideFastPath(named('Chicken Broth'), CLEAR)).toEqual({ settled: false, via: 'meat_name' });
    // The same record without the name settles safe: the name is what holds it.
    expect(decideFastPath(named(undefined), CLEAR).via).toBe('safe');
  });

  it.each([
    // English: the words, plurals, processed meats, broths
    'Chicken Broth', 'Beef Bouillon Cubes', 'Bone Broth', 'Turkey Gravy', 'Chicken Stock', 'Smoked HAM', 'Honey Ham Slices',
    'Hams', 'Pork Rinds', 'Beef Jerky', 'Hot Dogs', 'Hot-Dog', 'Hotdogs', 'Pepperoni Slices', 'Uncured Bacon',
    'Italian Sausages', 'Swedish Meatballs', 'Lamb Stew', 'Duck Confit', 'Lunch Meat', 'Veal Stock', 'Bison Burgers',
    'Cheeseburger', 'Venison Sticks', 'Roast Beef Deli Slices', 'Beef Consommé',
    // French
    'Jambon de Paris', 'Blanc de poulet', 'Bouillon de bœuf', 'Rillettes du Mans', 'Saucisson sec', 'Lardons fumés',
    'Fond de volaille', 'Merguez', 'Foie gras de canard',
    // German: whole words and compounds, umlauts and their ue spellings
    'Hähnchenbrust', 'Haehnchenbrust', 'Rindfleisch', 'Geflügelwurst', 'Hühnerbrühe', 'Huehnerbruehe', 'Weißwurst',
    'Wiener Würstchen', 'Schinkenwürfel', 'Frühstücksspeck', 'Putenbrust', 'Schweinebauch', 'Rinderbrühe', 'Gemüsebrühe',
    'Lammkeule', 'Truthahn Aufschnitt', 'Salami Milano',
    // Dutch
    'Rookworst', 'Kipfilet', 'Kip Kerrie', 'Rundvlees', 'Runderbouillon', 'Ontbijtspek', 'Kalkoenfilet', 'Gehaktballen',
    'Varkenshaas',
    // Spanish, Catalan, Portuguese
    'Jamón Serrano', 'Pechuga de pollo', 'Chorizo picante', 'Caldo de pollo', 'Salchichas', 'Pavo en lonchas',
    'Albóndigas', 'Pernil dolç', 'Botifarra', 'Brou de pollastre', 'Peito de frango', 'Linguiça', 'Chouriço', 'Presunto',
    // Italian
    'Prosciutto cotto', 'Brodo di carne', 'Mortadella Bologna', 'Petto di tacchino', 'Salsiccia', "'Nduja", 'Polpettine',
    // Meat names in the bake-off's records that the first cut missed
    'Salamisticks Klassik', 'Bio Pfännchen Frikadelle', 'Beans & Franks', 'bifteck', 'Poitrine paysanne',
    'Knorr Soupe Liquide Poule Vermicelles', 'Jumbo BBQ Sparerib Gegrild', 'Baby Back Ribs', 'Party Schmalz',
    'Carpaccio Rolletje', 'Frikandellen',
  ])('%s blocks safe', (name) => {
    expect(decideFastPath(named(name), CLEAR)).toEqual({ settled: false, via: 'meat_name' });
  });

  // PR #47 review: the species names on their own, singular and plural, with no
  // second meat or broth word in the name to carry the match.
  it.each([
    // English
    'Roasted Chickens', 'Smoked Turkeys', 'Whole Ducks', 'Geese Rillons', 'Rabbit Terrine', 'Wild Boar Terrine',
    'Oxtail Soup', 'Capon', 'Lambs',
    // German
    'Entenfond', 'Entenbrust', 'Ente süß-sauer', 'Kalbsfond', 'Kalbsleber', 'Rind Gulasch', 'Rindsuppe', 'Gänsebrust',
    'Gaensebrust', 'Gans', 'Hammelkeule', 'Hirschgulasch', 'Kaninchenkeule', 'Wildfond', 'Gemüsefond',
    // German sausages the bake-off's meat lists showed missing
    'Paprika-Lyoner', 'Rauch Mettenden', 'Mett',
    // Dutch
    'Runderfond', 'Rund Rendang', 'Eendenborst', 'Kalfsfond', 'Lamsrack', 'Konijn in zoetzuur',
    // French
    'Cuisses de lapin', "Confit d'oie", 'Coq au vin', 'Civet de sanglier', 'Terrine de gibier', 'Magret fumé',
    'Pintade', 'Chapon', 'Navarin de mouton', 'Chevreuil',
    // Spanish, Catalan, Portuguese
    'Conejo al ajillo', 'Conill', 'Coelho', 'Jabalí', 'Venado', 'Ciervo', 'Ganso', 'Chuletón de buey',
    'Hamburguesa de vacuno', 'Hambúrguer', 'Hambúrgueres', 'Javali',
    // Italian
    'Coniglio', 'Cinghiale', 'Cervo',
    // Round 2: plurals outside English
    'Lam in saus', 'Canards confits', 'Conejos al ajillo', 'Frangos assados', 'Conigli', 'Conills',
  ])('%s blocks safe (a species name alone)', (name) => {
    expect(decideFastPath(named(name), CLEAR)).toEqual({ settled: false, via: 'meat_name' });
  });

  // The morphology matrix: every species and core meat word, singular and
  // plural, in each covered language (German with its ae/ue spellings).
  const MEAT_WORD_FORMS = {
    English: 'chicken chickens turkey turkeys duck ducks goose geese lamb lambs rabbit rabbits boar boars capon capons ' +
      'oxtail oxtails ham hams sausage sausages steak steaks meatball meatballs burger burgers broth broths beef pork veal ' +
      'mutton venison bison poultry',
    French: 'poulet poulets poule poules volaille volailles canard canards dinde dindes dindon dindons oie oies lapin lapins ' +
      'coq coqs chapon chapons pintade pintades bœuf bœufs boeuf veau veaux agneau agneaux mouton moutons porc porcs ' +
      'sanglier sangliers chevreuil chevreuils gibier gibiers magret magrets jambon jambons saucisse saucisses viande ' +
      'viandes foie foies',
    Spanish: 'pollo pollos pavo pavos pato patos ganso gansos conejo conejos cerdo cerdos cordero corderos ternera terneras ' +
      'buey bueyes vacuno vacunos jabalí jabalíes venado venados ciervo ciervos jamón jamones salchicha salchichas ' +
      'albóndiga albóndigas hamburguesa hamburguesas caldo caldos carne carnes ave aves',
    Catalan: 'pollastre pollastres ànec ànecs dindi dindis conill conills xai xais vedella vedelles pernil pernils ' +
      'botifarra botifarres llonganissa llonganisses fuet fuets carn carns brou brous aviram',
    Portuguese: 'frango frangos porco porcos pato patos coelho coelhos cordeiro cordeiros vitela vitelas javali javalis ' +
      'presunto presuntos salsicha salsichas linguiça linguiças chouriço chouriços almôndega almôndegas hambúrguer ' +
      'hambúrgueres',
    Italian: 'pollo pollame tacchino tacchini anatra anatre coniglio conigli maiale maiali manzo manzi vitello vitelli ' +
      'agnello agnelli cinghiale cinghiali cervo cervi salame salami salsiccia salsicce polpetta polpette brodo brodi ' +
      'prosciutto prosciutti pancetta pancette mortadella mortadelle cotechino cotechini zampone zamponi bresaola ' +
      'bresaole guanciale guanciali',
    German: 'Huhn Hühner Huehner Hähnchen Ente Enten Gans Gänse Gaense Pute Puten Truthahn Truthähne Truthaehne Rind ' +
      'Rinder Kalb Kälber Kaelber Lamm Lämmer Laemmer Schwein Schweine Hammel Hirsch Hirsche Kaninchen Wurst Würste ' +
      'Wuerste Schinken Geflügel Frikadelle Frikadellen',
    Dutch: 'kip kippen kalkoen kalkoenen eend eenden gans ganzenborst rund runderen kalf kalveren lam lammeren varken ' +
      'varkens konijn konijnen worst worsten ham hammen biefstuk biefstukken gevogelte vlees',
  };
  it.each(Object.entries(MEAT_WORD_FORMS).flatMap(([language, forms]) => forms.split(' ').map((form) => [language, form])))(
    '%s: %s blocks safe',
    (_language, form) => {
      expect(decideFastPath(named(form), CLEAR)).toEqual({ settled: false, via: 'meat_name' });
    }
  );

  it.each([
    // The new words' guards and look-alikes
    "Entenmann's Little Bites", 'Leche entera sin lactosa', 'Chocolate Fondant', 'Fondue Savoyarde', 'Rundkornreis',
    'Lamsoor', "Lamb's Lettuce", 'Lamb’s Lettuce', 'Lambs Lettuce', 'Fruchtgummi Schmetterlinge',
    // Round 2's plurals and their look-alikes (German "ganzen" means whole)
    'Vollmilch-Schokolade mit ganzen Haselnüssen', 'Zumo de manzana',
    'Avellanas tostadas', 'Patatas fritas', 'Lambrusco', 'Coquilles Saint-Jacques', 'Brousse du Rove',
    'Polli Pesto alla Genovese',
    // Left out on purpose: they mostly name something that isn't meat
    'Wildreis', 'Huevos de gallinas camperas', 'Quail Eggs', 'La Vaca que ríe', 'Quinoa from Peru',
  ])('%s still settles safe (a new word\'s look-alike, or a word left out)', (name) => {
    expect(decideFastPath(named(name), CLEAR).via).toBe('safe');
  });

  it.each([
    // Whole words only: the re-grill's false hit, and its neighbours
    'Champions ganze Köpfe', 'Champignons', 'Chamomile Tea', 'Hamachi', 'Porcini Mushrooms',
    'Beefsteak Tomatoes', 'Turkish Delight', 'Chickpeas', 'Carnauba Candy', 'Apollo Rice Cakes',
    // Guarded stems, and look-alikes from the bake-off's replayed safes
    'FLEISCHMANNS Unsalted Soft Spread', 'Fleischlos Grillen', 'Spekjes',
    'Speckled Butter Beans', 'Pate De Tomate Seco Con Aceitunas', 'burrata di bufala', 'Frischkäse aus Ziegenmilch',
    'Hela Schaschlik Gewürz- Ketchup', 'Leche entera', 'Chili Seasoning Mix', 'Soup', "Frank's RedHot Sauce",
    'Butterschmalz', 'Ribena Blackcurrant',
    // No usable name
    undefined, null, '', 42,
  ])('%s still settles safe', (name) => {
    expect(decideFastPath(named(name), CLEAR).via).toBe('safe');
  });

  it.each(['Spekulatius Aufstrich', 'Speculaas'])('%s (spiced biscuit) is not meat, but it is a grain food', (name) => {
    expect(decideFastPath(named(name), CLEAR).via).toBe('grain_name');
  });

  it('never blocks unsafe: Jev\'s settled unsafe is unchanged by the name', () => {
    const product = off({ product_name: 'Chicken Nuggets', ingredients_text: 'chicken, enriched wheat flour, salt.' });
    expect(decideFastPath(product, WHEAT)).toEqual(decideFastPath({ ...product, product_name: undefined }, WHEAT));
    expect(decideFastPath(product, WHEAT).via).toBe('unsafe');
  });

  it('is reported only when it alone stops a safe, so its count is the check\'s cost', () => {
    expect(decideFastPath(named('Chicken Broth', { traces_tags: ['en:gluten'] }), CLEAR).via).toBe('gluten_tag');
    expect(decideFastPath(named('Chicken Broth', { traces_tags: ['fr:non'] }), CLEAR).via).toBe('unknown_tag');
    expect(decideFastPath(named('Chicken Noodle Soup', { ingredients_text: 'chicken, noodles, water.' }), CLEAR).via).toBe('pattern_match');
    expect(decideFastPath(named('Chicken Broth'), { ...CLEAR, looks_complete: 0.3 }).via).toBe('list_quality');
    expect(decideFastPath(named('Chicken Broth'), { ...CLEAR, meat_poultry: 0.9 }).via).toBe('not_clear');
  });

  it('is not a code gate: Jev is still asked, because the name never blocks unsafe', () => {
    expect(fastPathGate(named('Chicken Broth'))).toBeNull();
  });
});

describe('decideFastPath: a name that usually means gluten blocks safe (F5 disputes, 2026-12-16)', () => {
  // Jev never sees the name. A tidy list that leaves out the flour ("Spaghetti":
  // water, salt) reads as complete, and Claude calls it incomplete.
  const named = (product_name, ingredients_text = 'water, sugar, yeast, salt.', over = {}) =>
    off({ product_name, ingredients_text, ...over });

  it.each([
    ['Spaghetti', 'Water, salt.'],
    ['Sandwich Bread', 'Water, sugar, yeast, salt.'],
    ['Beer', 'Water, hops, yeast.'],
    ['Crackers', 'Vegetable oil, salt, yeast.'],
    ['Chocolate Chip Cookies', 'Sugar, chocolate chips, butter, eggs, salt.'],
    ['Frozen Pizza', 'Tomatoes, mozzarella cheese, olive oil, basil, salt.'],
  ])('%s (%s) goes to Claude, and only the name holds it', (name, list) => {
    expect(decideFastPath(named(name, list), CLEAR)).toEqual({ settled: false, via: 'grain_name' });
    expect(decideFastPath(named(undefined, list), CLEAR).via).toBe('safe');
  });

  // Singular and plural per language, as for the meat matrix.
  const GRAIN_FOOD_FORMS = {
    English: ['bread', 'breads', 'bun', 'buns', 'bagel', 'bagels', 'dinner roll', 'egg rolls', 'croissant', 'croissants',
      'tortilla', 'tortillas', 'wrap', 'wraps', 'crouton', 'croutons', 'dough', 'pie crust', 'pasta', 'pastas', 'macaroni',
      'mac & cheese', 'lasagna', 'lasagne', 'ravioli', 'penne', 'linguine', 'fettuccine', 'ramen', 'udon', 'noodle', 'noodles',
      'dumpling', 'dumplings', 'cookie', 'cookies', 'biscuit', 'biscuits', 'cracker', 'crackers', 'pretzel', 'pretzels',
      'wafer', 'wafers', 'cake', 'cakes', 'cupcakes', 'muffin', 'muffins', 'brownie', 'brownies', 'donut', 'doughnuts',
      'pastry', 'pastries', 'pie', 'pies', 'pancake', 'waffles', 'scone', 'scones', 'pizza', 'pizzas', 'granola', 'cereal',
      'cereals', 'corn flakes', 'beer', 'beers', 'lager', 'ale', 'stout', 'flour', 'stuffing', 'sandwich', 'sandwiches',
      'burrito', 'burritos', 'licorice', 'graham crackers', 'whole wheat', 'oatmeal', 'malt balls', 'Maltesers', 'breadstick', 'Breadsticks', 'Shortbread', 'Sourdough',
      'Original Hawaiian Sweet Rolls', 'Yorkshire puddings', 'digestives', 'ginger snaps', 'sundae cones', 'fish sticks', 'nuggets',
      'onion rings', 'fish & chips', 'toast', 'tiramisu', 'Mac‑and‑cheese', 'Mac  & cheese', 'root vegetable pie',
      'tempura', 'multigrain', 'tabbouleh', 'loaf', 'loaves', 'ciabatta', 'ciabattas', 'pita', 'pitas', 'naan', 'naans', 'spaghetti',
      'spaghettis', 'tortellini', 'tortellinis', 'rigatoni', 'fusilli', 'vermicelli', 'gyoza', 'gyozas', 'potsticker', 'potstickers',
      'wonton', 'wontons', 'cheesecake', 'cheesecakes', 'pilsner', 'pilsners', 'samosa', 'samosas', 'breaded', 'battered', 'liquorice',
      'gingerbread', 'cornbread', 'flatbread', 'flatbreads', 'crispbread', 'shortcake', 'hotcakes', 'teacakes', 'plumcake', 'pitta',
      'crumpet', 'crumpets', 'rusk', 'rusks', 'wholemeal', 'Pop-Tarts', 'eclair', 'eclairs', 'profiteroles', 'baklava', 'pierogi',
      'calzone', 'calzoni', 'Mac&Cheese', "Mac'n'Cheese", 'Fish_Sticks', 'Fish.Sticks', 'Fish&Chips', 'Spa\u00adghetti', 'Spa\u200bghetti'],
    French: ['pain', 'pains', 'baguette', 'brioches', 'biscotte', 'biscottes', 'gâteau', 'gâteaux', 'gaufre', 'gaufres',
      'gaufrettes', 'crêpe', 'crêpes', 'galette', 'galettes', 'sablés', 'madeleine', 'madeleines', 'pâtes', 'pâte feuilletée',
      'pâte brisée', 'nouilles', 'coquillettes', 'quiche', 'quiches', 'tarte', 'tartes', 'bière', 'bières', 'céréales',
      'farine', 'beignets', 'réglisse', 'vermicelles', 'briochettes', 'gressins', 'raviole', 'ravioles', 'spéculoos', 'pâté en croûte',
      'taboulé', 'feuilletés', 'marbré au chocolat', 'cornets', 'tartelette', 'tartelettes', 'panée', 'panées', 'croque-monsieur'],
    Spanish: ['pan', 'panes', 'galleta', 'galletas', 'bizcocho', 'bizcochos', 'magdalena', 'magdalenas', 'pastel',
      'pasteles', 'tarta', 'tartas', 'fideo', 'fideos', 'macarrones', 'espaguetis', 'harina', 'empanada', 'empanadillas',
      'croqueta', 'croquetas', 'churros', 'cerveza', 'cervezas', 'cereales', 'regaliz', 'copos de avena', 'macarrón', 'lasaña vegana', 'bollitos', 'sobao', 'sobaos', 'tostadas', 'tostaditas', 'bizcochitos', 'barquillos', 'rosquilla', 'rosquillas', 'rosquilletas', 'panecillo', 'panecillos', 'rebozado', 'rebozadas'],
    Catalan: ['pa de pagès', 'galeta', 'galetes', 'magdalenes', 'fideus', 'macarrons', 'cervesa', 'cerveses', 'farina', 'croquetes', 'pa blanc', 'pans', 'pastís', 'pastissos'],
    Portuguese: ['pão', 'pães', 'bolacha', 'bolachas', 'biscoito', 'biscoitos', 'bolo', 'bolos', 'massa', 'massas', 'macarrão',
      'esparguete', 'farinha', 'cerveja', 'cervejas', 'cereais', 'torradas', 'pastéis', 'macarrões'],
    Italian: ['pane', 'panino', 'panini', 'grissini', 'fette biscottate', 'biscotto', 'biscotti', 'taralli', 'piadina', 'piadine',
      'focaccia', 'focacce', 'pizze', 'torta', 'torte', 'crostata', 'cornetti', 'panettone', 'pandoro', 'gnocchi', 'tagliatelle',
      'orecchiette', 'maccheroni', 'birra', 'birre', 'cereali', 'pani', 'grano duro', 'pizzetta', 'pizzette', 'frollino', 'frollini', 'grissinetti', 'tarallini',
      'colomba', 'cantucci', 'krumiri', 'tramezzini', 'sfogliatine', 'tortini', 'frese', 'pinsa', 'krapfen', 'savoiardi', 'passatelli', 'tarallucci', 'crostino',
      'crostini', 'impanato', 'impanate', 'liquirizia', 'farfalle', 'conchiglie', 'bucatini', 'paccheri', 'ziti', 'cannelloni',
      'manicotti', 'pappardelle', 'tagliolini', 'ditalini', 'stelline', 'agnolotti', 'cappelletti', 'mezzelune', 'fregola',
      'merendina', 'merendine', 'panzerotto', 'panzerotti'],
    German: ['Brot', 'Brote', 'Vollkornbrot', 'Brötchen', 'Knäckebrot', 'Keks', 'Butterkekse', 'Kuchen', 'Marmorkuchen', 'Torte',
      'Torten', 'Gebäck', 'Nudel', 'Nudeln', 'Bandnudeln', 'Teigwaren', 'Spätzle', 'Semmel', 'Brezel', 'Brezeln', 'Zwieback',
      'Waffel', 'Waffeln', 'Bier', 'Biere', 'Müsli', 'Mehl', 'Knödel', 'Maultaschen', 'Strudel', 'Lakritz', 'Weißbier', 'Schwarzwälder Kirschtorte', 'Kuchenmischung', 'Vollkorntoast',
      'Grießbrei', 'Bretzel', 'Backfisch', 'Milchschnitte', 'Spekulatius', 'Radler', 'Stollen', 'Broetchen', 'Muesli', 'paniert', 'panierte', 'Plätzchen', 'Hörnchen',
      'Gebackener Camembert', 'Gebackene Champignons'],
    Dutch: ['brood', 'volkorenbrood', 'broodjes', 'koek', 'koekjes', 'ontbijtkoek', 'beschuit', 'taart', 'gebak', 'pannenkoeken',
      'stroopwafel', 'stroopwafels', 'deeg', 'bloem', 'meel', 'noedels', 'deegwaren', 'bier', 'kroket', 'kroketten', 'broden', 'speculaas', 'speculaasblokjes', 'kruidnoten', 'pastasalade', 'tosti', 'bitterballen',
      'Knäckebröd', 'rond volkoren', 'pepernoten', 'gepaneerd', 'gepaneerde', 'sprits', 'gebakken uitjes'],
  };
  it.each(Object.entries(GRAIN_FOOD_FORMS).flatMap(([language, forms]) => forms.map((form) => [language, form])))(
    '%s: %s blocks safe',
    (_language, form) => {
      expect(decideFastPath(named(form), CLEAR)).toEqual({ settled: false, via: 'grain_name' });
      expect(decideFastPath(named(form.toUpperCase()), CLEAR).via).toBe('grain_name');
    }
  );

  // An exception must not swallow a real food because of the word before it:
  // "Pepper Pasta" once read as the Italian "per pasta" (review round 2).
  it.each(['Red Pepper', 'Super', 'Mini', 'Organic', 'Caprice', 'Beetroot', 'Fiesta', 'Caper'])(
    'every form above is still held after "%s"',
    (prefix) => {
      expect(decideFastPath(named(prefix), CLEAR).via).toBe('safe'); // the prefix alone proves nothing
      const missed = Object.values(GRAIN_FOOD_FORMS).flat().filter((f) => decideFastPath(named(`${prefix} ${f}`), CLEAR).via !== 'grain_name');
      expect(missed).toEqual([]);
    }
  );

  // Nor because of what it's compounded with: each guard covers one whole word.
  it.each([
    'Fudgeschnitte', 'Orangeschnitte', 'Volkorenrijstcrackers', 'Volkorenrijstpasta', 'Vollkornreiswaffeln', 'Pfannküchen',
    'Brotaufstrich mit Keks', 'Broodbelegkoek', 'Rice Cakes & Cookies', 'Root Beer Cake', 'Pasta Sauce with Spaghetti',
  ])('%s is still held', (name) => {
    expect(decideFastPath(named(name), CLEAR).via).toBe('grain_name');
  });

  it.each([
    // Foods that only look like the words above, or are made without gluten
    'Pasta Sauce', 'Pasta de cacao', 'Pasta di mandorle', 'Pizza Sauce', 'Rice Cakes', 'Root Beer', 'Ginger Beer', 'Ginger Ale',
    'Tart Cherry Juice', 'Pâte à tartiner', 'Pâtes de fruits', 'Brotaufstrich', 'Broodbeleg', 'Bloemkool', 'Buckwheat Honey',
    'Küchenkräuter', 'Gebackene Bohnen', 'Pancetta Sauce', 'Painted Hills Salsa', 'Panna cotta', 'Spanish Olives', 'Maltodextrin',
    'Kale Chips', 'Whale Watch Salsa', 'Bundaberg Lemonade', 'Wrapped Caramels', 'Piece of Fruit', 'Tomato Ketchup', 'Butterschmalz', '5 brotes', 'Queso de pasta azul', 'Formaggio a pasta dura', 'Rice-Cakes', 'Root-Beer', 'Salsa para pasta', 'Sauce pour pâtes',
    'Zonnebloemolie', 'Toasted Almonds', 'Kuechenkraeuter', 'Tootsie Rolls', 'Almendras tostadas', 'Geschnittene Tomaten', 'Vollkornreis', 'Volkorenrijst',
    'Pastis de Marseille',
    undefined, null, '', 42,
  ])('%s is not a grain food', (name) => {
    expect(decideFastPath(named(name), CLEAR).via).not.toBe('grain_name');
  });

  it('never touches unsafe, and is reported only when it alone stops a safe', () => {
    const bread = off({ product_name: 'Bread', ingredients_text: 'enriched wheat flour, water, salt.' });
    expect(decideFastPath(bread, WHEAT)).toEqual(decideFastPath({ ...bread, product_name: undefined }, WHEAT));
    expect(decideFastPath(named('Bread', undefined, { traces_tags: ['en:gluten'] }), CLEAR).via).toBe('gluten_tag');
    expect(decideFastPath(named('Bread'), scores({ looks_complete: 0.3 })).via).toBe('list_quality');
    expect(decideFastPath(named('Chicken Sandwich'), CLEAR).via).toBe('meat_name');
    expect(fastPathGate(named('Bread'))).toBeNull();
  });
});

describe('decideFastPath: a single-item list never settles safe (F5 disputes, 2026-12-16)', () => {
  it.each([
    'Candy', 'Chocolate', 'Crunchy kettle cooked potato chips', 'Assorted milk and dark chocolates with soft centres.',
    'Milk chocolate egg with caramel and fudge inclusions (10,0%).', 'Ingredients: Candy', 'Peanuts',
    // What follows the first sentence is a warning or a blurb, not the list
    'Candy. May contain milk, soy.', 'Candy\nContains: milk, soy', 'Candy,', ' , Candy ; ',
    // An allergen line never supplies the second item, however it's joined on
    'Candy.May contain milk, soy.', 'Candy; may contain milk, soy.', 'Candy,\nContains: milk, soy.', 'Candy (contains milk, soy).',
    'Contains: milk, soy.', 'Allergens: milk, soy', 'Bonbons, peut contenir: lait, soja', 'Caramelos; puede contener leche, soja',
    'Caramels, pot contenir llet, soja', 'Balas, pode conter leite, soja', 'Caramelle, può contenere latte, soia',
    'Bonbons, kann Spuren von Milch, Soja enthalten', 'Bonbons; enthält: Milch, Soja', 'Snoep, kan sporen van melk, soja bevatten',
    'Snoep; bevat: melk, soja', 'Candy; Allergy Advice: Milk, Soy.', 'Candy; Allergen Information: Milk, Soy.',
    'Snoep; allergenen: melk, soja.', 'Caramels; al·lèrgens: llet, soja.', 'Caramels; aŀlèrgens: llet, soja.',
    'Candy; Contains: one or more of the following: milk, soy.', 'Candy; contains two allergens: milk, soy',
    'Candy (Allergy Advice – may contain): milk, soy.', 'Candy [May contain]: milk, soy.', 'Candy (Allergens): milk, soy.',
    'Candy (may contain) milk, soy',
    // The tail of a list whose start is gone
    'Contains 2% or less of: salt, natural flavor, citric acid.', 'Ingredients: contains less than 2% of salt, sugar',
    'Whey (contains milk), sugar, salt', // a real list: a note in brackets ends it, which only costs speed
    'Caramelos; información sobre alérgenos: leche, soja', 'Candy; made in a facility that handles milk, soy',
    'Candy; produced on shared equipment with milk, soy', 'Candy; store in a cool, dry place',
  ])('%j goes to Claude', (text) => {
    expect(decideFastPath(off({ ingredients_text: text }), CLEAR)).toEqual({ settled: false, via: 'single_item' });
  });

  it.each([
    'Peanuts, salt.', 'Tomatoes; salt', 'Milk chocolate (sugar, cocoa butter, milk).', 'Ingredients: Corn, oil, salt.',
    'Purified water, vitamin B. 12, salt', 'Puré de manzana (65,5%), puré de arándano (34,5%)', 'sugar,\nsalt',
    'Ingredients:\nCorn, oil, salt', 'INGREDIENTS\nCorn, oil, salt', 'Zutaten: Mais, Salz', 'Peanuts, contains 2% or less of: salt, sugar',
    'Peanuts, contains less than 2% of salt, sugar', 'Peanuts, contains two percent or less of salt, sugar',
    'Sugar, salt, whey (contains milk)', 'Corn, salt. Contains: milk', 'Peanuts, salt, may contain milk',
  ])('%j still settles safe', (text) => {
    expect(decideFastPath(off({ ingredients_text: text }), CLEAR).via).toBe('safe');
  });

  it('stays linear on a long run of spaces or separators', () => {
    for (const unit of [' ', ',\n', '\n ', 'contains ', '(contains ']) {
      const text = `Candy; contains${unit.repeat(Math.ceil(100000 / unit.length))}x`;
      const started = performance.now();
      decideFastPath(off({ product_name: text, ingredients_text: text }), CLEAR);
      expect(performance.now() - started, JSON.stringify(unit)).toBeLessThan(1000);
    }
  });

  it('never touches unsafe: one listed grain is enough', () => {
    expect(decideFastPath(off({ ingredients_text: 'Wheat flour' }), WHEAT).via).toBe('unsafe');
  });

  it('holds a list that only repeats the product name, commas and all', () => {
    const name = 'Green apple jumbo twists, green apple';
    expect(decideFastPath(off({ product_name: name, ingredients_text: `${name.toUpperCase()}.` }), CLEAR).via).toBe('single_item');
    for (const text of [`Ingredients: ${name}`, `${name}. May contain milk, soy.`, `${name} (contains milk, soy).`, `Ingredients: ${name}; contains: milk, soy`]) {
      expect(decideFastPath(off({ product_name: name, ingredients_text: text }), CLEAR).via, text).toBe('single_item');
    }
    // The name repeated with other punctuation is still one item, not two
    for (const [title, copy] of [
      ['Green Apple Jumbo Twists – Green Apple', 'Green apple jumbo twists, green apple'],
      ['Crunchy Kettle Cooked Potato Chips', 'Crunchy, kettle cooked potato chips'],
      ['Crème Brûlée Candy Sea Salt', 'INGREDIENTS: CREME BRULEE, CANDY; SEA SALT'],
    ]) {
      for (const tail of ['', '.', '. May contain milk, soy.', ' — contains: milk, soy', ' (contains milk, soy)', '\nAllergens: milk, soy']) {
        expect(decideFastPath(off({ product_name: title, ingredients_text: copy + tail }), CLEAR).via, copy + tail).toBe('single_item');
      }
    }
    // A list that opens with the name and goes on is a list
    expect(decideFastPath(off({ product_name: 'Cocoa, 85%', ingredients_text: 'Cocoa butter, sugar.' }), CLEAR).via).toBe('safe');
    expect(decideFastPath(off({ product_name: 'Sea Salt Peanuts', ingredients_text: 'Sea salt peanuts, sunflower oil.' }), CLEAR).via).toBe('safe');
    const three = 'Green apple jumbo twists, green apple, family pack';
    for (const tail of ['', '. Contains: milk, soy.', ' — Contains: milk, soy.', ' – Store in a cool, dry place.', ' 200 g, resealable']) {
      expect(decideFastPath(off({ product_name: three, ingredients_text: three + tail }), CLEAR).via, tail).toBe('single_item');
    }
    expect(decideFastPath(off({ product_name: 'Peanuts', ingredients_text: 'Peanuts, salt.' }), CLEAR).via).toBe('safe');
    expect(decideFastPath(off({ product_name: 'Peanuts, salted', ingredients_text: 'Peanuts, salt.' }), CLEAR).via).toBe('safe');
  });

  it.each([
    // A name that shares a word with the note, or runs past the first sentence
    ['Candy Store', 'Candy. Store in a cool, dry place.'],
    ['Candy Store', 'Candy (Store in a cool, dry place).'],
    ['Candy Store', 'Candy\nStore in a cool, dry place.'],
    ['Candy Store', 'Candy – store in a cool, dry place.'],
    ['Raspberry Made In France', 'Raspberry. Made in France, individually wrapped.'],
    ['Chocolate Orange', 'Chocolate. Orange, raspberry and mint varieties available.'],
    ['Cocoa, 85%', 'Cocoa, 85%, family pack.'],
  ])('a name never hides the note or sentence end that holds a record: %s (%j)', (name, text) => {
    expect(decideFastPath(off({ product_name: name, ingredients_text: text }), CLEAR).via).toBe('single_item');
  });

  it.each([[['Peanuts']], [{ name: 'Peanuts' }], [42], [null]])('a malformed name (%j) is no name, not an error', (name) => {
    expect(decideFastPath(off({ product_name: name, ingredients_text: 'Peanuts, salt.' }), CLEAR).via).toBe('safe');
    expect(decideFastPath(off({ product_name: name, ingredients_text: 'Peanuts' }), CLEAR).via).toBe('single_item');
  });

  it('the name checks are reported first, so meat_name keeps its meaning', () => {
    expect(decideFastPath(off({ product_name: 'Chicken', ingredients_text: 'Candy' }), CLEAR).via).toBe('meat_name');
    expect(decideFastPath(off({ product_name: 'Cookies', ingredients_text: 'Candy' }), CLEAR).via).toBe('grain_name');
  });
});

describe('fastPathGate: records the fast path never judges (a hit means no Jev call)', () => {
  const unsafeRecord = { ingredients_text: 'wheat flour, salt.' };

  it('passes a plain Open Food Facts record', () => {
    expect(fastPathGate(off())).toBeNull();
    expect(fastPathGate(off({ labels_tags: ['en:organic', 'en:vegan', 'fr:ab-agriculture-biologique'] }))).toBeNull();
  });

  it.each([
    ['source', { source: 'usda' }],
    ['source', { source: 'upcitemdb' }],
    ['source', { source: 'nutritionix' }],
    ['no_text', { ingredients_text: '' }],
    ['no_text', { ingredients_text: '   ' }],
    ['no_text', { ingredients_text: null }],
    ['gf_label', { labels_tags: ['en:no-gluten'] }],
    ['label_text', { labels_tags: ['en:contains-gluten'] }],
    ['label_text', { labels_tags: ['en:gluten-free-oats'] }],
    ['label_text', { labels_tags: ['it:senza-glutine'] }],
    ['label_text', { labels_tags: ['es:sin-glúten'] }],
    ['label_text', { labels_tags: ['fr:sans-gluten'] }],
    ['label_text', { labels_tags: ['fr:convient-aux-cœliaques'] }],
    ['label_text', { labels_tags: ['de:für-zöliakie-betroffene'] }],
    ['label_text', { labels_tags: ['nl:geschikt-voor-coeliakie'] }],
    ['label_text', { labels_tags: ['it:adatto-ai-celiachi'] }],
    ['label_text', { labels_tags: ['es:apto-para-celíacos'] }],
    ['signal_note', { allergens_tags: ['en:gluten'] }],
  ])('%s: %j', (via, over) => {
    expect(fastPathGate(off(over))).toBe(via);
    // Whatever Jev would have said, the gate wins.
    expect(decideFastPath(off(over), CLEAR)).toEqual({ settled: false, via });
    if (via !== 'no_text' && via !== 'signal_note') {
      expect(decideFastPath(off({ ...unsafeRecord, ...over }), WHEAT)).toEqual({ settled: false, via });
    }
  });

  it('falls through without scores', () => {
    expect(decideFastPath(off(), null)).toEqual({ settled: false, via: 'no_scores' });
  });
});

describe('decideFastPath on the bake-off\'s reviewed misses (real records, recorded Jev v2 scores)', () => {
  const SINGLE_ITEM_TOO = new Set(['off-01429507', 'off-8445291930452', 'off-8590421620854', 'off-8717953193407', 'off-8718906926820']);
  it.each(JEV_BAKEOFF.listQuality.map((r) => [r.id, r]))('%s falls through on list quality', (id, r) => {
    expect(r.opus).toMatch(/^caution/);
    expect(decideFastPath(r.product, r.scores)).toEqual({ settled: false, via: 'list_quality' });
    // With Jev calling the list fine, only the single-item check can still hold
    // it (a description, or nutrition text with no commas); the rest settle safe.
    const fine = { ...r.scores, is_ingredient_list: 0.99, looks_complete: 0.99 };
    expect(decideFastPath(r.product, fine).via).toBe(SINGLE_ITEM_TOO.has(id) ? 'single_item' : 'safe');
  });

  it('the tofu with trace tag en:Glutine falls through on the tag (the graded run\'s false-safe)', () => {
    const { product, scores: s, opus } = JEV_BAKEOFF.tofu;
    expect(product.traces_tags).toContain('en:Glutine');
    expect(opus).toBe('caution/may_contain');
    expect(decideFastPath(product, s)).toEqual({ settled: false, via: 'gluten_tag' });
    // Without the tag, the same record settles safe: the tag check is what holds it.
    expect(decideFastPath({ ...product, traces_tags: [] }, s).via).toBe('safe');
  });

  it('rice semolina never settles unsafe on v2\'s scores (v1 scored it 0.65)', () => {
    const { product, scores: s, v1Wheat } = JEV_BAKEOFF.riceSemolina;
    expect(product.ingredients_text).toContain('semoule de riz');
    expect(s.wheat).toBeLessThan(0.5);
    const d = decideFastPath(product, s);
    expect(d.settled).toBe(false);
    // Without its trace tag, the pattern match still blocks safe.
    expect(decideFastPath({ ...product, traces_tags: [] }, s)).toEqual({ settled: false, via: 'pattern_match' });
    // The rule alone can't tell rice semolina from wheat semolina: v2's
    // narrower wheat question is the fix, so a reworded question is a regression.
    expect(decideFastPath({ ...product, traces_tags: [] }, { ...s, wheat: v1Wheat }).via).toBe('unsafe');
  });

  it('"dextrose de blé" falls through to Claude (T3)', () => {
    const { product, scores: s, opus } = JEV_BAKEOFF.wheatDextrose;
    expect(opus).toBe('caution/undeclared_source');
    expect(s.wheat).toBeGreaterThanOrEqual(0.5);
    expect(decideFastPath(product, s)).toEqual({ settled: false, via: 'wheat_sugar' });
  });
});

describe('fast-path templates carry nothing from the record but the grain word', () => {
  it('the unsafe explanation holds no other ingredient text', () => {
    const d = decideFastPath(off({ ingredients_text: 'secret-sauce, wheat flour, mystery-spice.' }), WHEAT);
    expect(JSON.stringify(d.result)).not.toMatch(/secret|mystery/);
  });

  it('the safe result is the same for every record', () => {
    const a = decideFastPath(off({ ingredients_text: 'rice, water.' }), CLEAR);
    const b = decideFastPath(off({ ingredients_text: 'potatoes, sunflower oil, salt.' }), CLEAR);
    expect(a).toEqual(b);
  });
});

describe('fast-path live-eval cases (offline shape check)', () => {
  it('every extra case is a synthetic Open Food Facts record that reaches Jev (no gate hit)', async () => {
    const { JEV_FAST_PATH_CASES } = await import('./evals/jev-fast-path-cases.js');
    expect(JEV_FAST_PATH_CASES.length).toBeGreaterThanOrEqual(10);
    for (const c of JEV_FAST_PATH_CASES) {
      expect(['safe', 'caution', 'unsafe', 'not-safe'], c.id).toContain(c.expect);
      expect(fastPathGate(c.product), c.id).toBeNull();
    }
    expect(new Set(JEV_FAST_PATH_CASES.map((c) => c.id)).size).toBe(JEV_FAST_PATH_CASES.length);
  });

  it('the meat-name cases are held by the name alone: with every question clear they fall through on meat_name', async () => {
    const { JEV_FAST_PATH_CASES } = await import('./evals/jev-fast-path-cases.js');
    const meat = JEV_FAST_PATH_CASES.filter((c) => ['F11', 'F12'].includes(c.id));
    expect(meat.length).toBeGreaterThanOrEqual(2);
    for (const c of meat) {
      expect(c.expect, c.id).not.toBe('safe');
      expect(decideFastPath(c.product, CLEAR), c.id).toEqual({ settled: false, via: 'meat_name' });
      expect(decideFastPath({ ...c.product, product_name: undefined }, CLEAR).via, c.id).toBe('safe');
    }
  });

  it('the incomplete-record cases are held by the new checks alone', async () => {
    const { JEV_FAST_PATH_CASES } = await import('./evals/jev-fast-path-cases.js');
    const via = Object.fromEntries(
      JEV_FAST_PATH_CASES.filter((c) => ['F13', 'F14', 'F15', 'F16'].includes(c.id)).map((c) => {
        expect(c.expect, c.id).not.toBe('safe');
        return [c.id, decideFastPath(c.product, CLEAR).via];
      })
    );
    expect(via).toEqual({ F13: 'grain_name', F14: 'grain_name', F15: 'single_item', F16: 'single_item' });
  });
});
