/**
 * OOSAI-Lite Layer 1 Clinical Gazetteer (Pure ESM, Zero Dependencies, < 1 ms)
 *
 * Compiles a normalized lowercase token-trie longest-match index over:
 *  - Synced OneHealth Master Catalogs (prescriptions, investigations, diagnoses, complaints, allergies)
 *  - Active Specialty Terminology Packs (canonical + exact target terms)
 *  - Built-in Indian OP Drug Brands, NLEM Generics, RadLex Findings/Anatomy, and LOINC Labs
 */

const TOKEN_RE = /[A-Za-z]+|\d+(?:\.\d+)?/g;

// Everyday English / non-specific modifier tokens that must NEVER match as standalone 1-token entities
const GAZETTEER_STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'of', 'in', 'on', 'at', 'to', 'for', 'with', 'from', 'by', 'as',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'has', 'had', 'have', 'do', 'does', 'did',
  'no', 'not', 'nor', 'none', 'nil', 'all', 'any', 'some', 'many', 'much', 'more', 'most', 'very',
  'can', 'may', 'will', 'would', 'could', 'should', 'must', 'might', 'shall', 'out', 'off', 'up',
  'age', 'pan', 'man', 'men', 'day', 'days', 'week', 'weeks', 'month', 'months', 'year', 'years',
  'old', 'new', 'good', 'poor', 'bad', 'well', 'high', 'low', 'mild', 'moderate', 'severe',
  'small', 'large', 'minimal', 'marked', 'normal', 'abnormal', 'positive', 'negative', 'present',
  'absent', 'acute', 'chronic', 'left', 'right', 'bilateral', 'unilateral', 'upper', 'lower',
  'middle', 'anterior', 'posterior', 'medial', 'lateral', 'superior', 'inferior', 'proximal',
  'distal', 'focal', 'diffuse', 'stable', 'clear', 'free', 'seen', 'noted', 'found', 'shows',
  'patient', 'history', 'family', 'father', 'mother', 'brother', 'sister', 'sibling',
  'tablet', 'tablets', 'tab', 'capsule', 'capsules', 'cap', 'syrup', 'syp', 'injection', 'inj',
  'ointment', 'cream', 'gel', 'drop', 'drops', 'inhaler', 'spray', 'powder', 'sachet',
  'mg', 'mcg', 'ml', 'gm', 'iu', 'nos', 'unit', 'units', 'daily', 'twice', 'once', 'thrice',
  'pain', 'ache', 'test', 'tests', 'scan', 'scans', 'view', 'views', 'level', 'levels',
  'profile', 'panel', 'exam', 'study', 'report', 'note', 'plan', 'dose', 'route', 'oral',
  'side', 'part', 'area', 'base', 'wall', 'lobe', 'line', 'size', 'form', 'type', 'care',
]);

// 2-letter acronyms that must appear in uppercase in the input text to avoid prose collisions
const CASE_SENSITIVE_SHORT_ACRONYMS = new Set([
  'ct', 'hb', 'dm', 'ms', 'pe', 'ra', 'af', 'bp', 'hr', 'rr', 'iv', 'im', 'sc', 'od', 'bd', 'hs',
]);

const FORM_WORDS_RE =
  /\b(?:tab(?:let)?s?|cap(?:sule)?s?|syp|syrup|inj(?:ection)?|oint(?:ment)?|cream|gel|drops?|inhaler|spray|susp(?:ension)?|powder|sachet|sr|mr|er|xl|cr|duo|forte|plus|dt|md)\b/gi;

const DRUG_SUFFIX_RE =
  /(?:mycin|cillin|prazole|statin|sartan|dipine|olol|formin|glimepiride|gliptin|gliflozin|floxacin|vir|mab|pam|lam|zepam|caine|fenac|coxib|tidine|setron|lukast|tadine|rizine|conazole|phylline|terol|sonide|solone|sone|parin|xaban|grel|platin|rubicin|nitrate|thiazide|fibrate|cycline|navir)$/i;

const TEST_KEYWORD_RE =
  /\b(?:scan|mri|ct|x-?ray|ultrasound|usg|echo|echocardiogram|echocardiography|ecg|ekg|electrocardiogram|angiography|endoscopy|colonoscopy|biopsy|profile|panel|test|assay|culture|serum|troponin|cardiotocography|mammography|dexa|eeg|emg|spirometry|audiometry|urinalysis|hba1c|cbc|cbp|fbs|ppbs|rbs|lft|rft|kft|tft|tsh|crp|esr|tmt|ogtt|ctpa)\b/i;

const ANATOMY_KEYWORD_RE =
  /\b(?:lung|lungs|lobe|lobes|costophrenic|mediastinal|mediastinum|perihilar|paratracheal|subcarinal|hilum|pleura|pleural\s+space|pericardium|diaphragm|vertebra|vertebral|spine|cervical|thoracic|lumbar|sacral|aorta|trachea|bronchus|ventricle|atrium|valve|hip|knee|shoulder|ankle|wrist|elbow|acetabulum|meniscus|ileum|ilium|liver|spleen|kidney|kidneys|gallbladder|pancreas|prostate|breast|brain|uterus|ovary|ovaries|cervix|coronary\s+artery)\b/i;

const PROCEDURE_SUFFIX_RE = /(?:ectomy|plasty|otomy|ostomy|stomy)$/i;
const TEST_SUFFIX_RE = /(?:scopy|graphy|metry)$/i;

// Built-in starter seeds covering Indian OP brands, NLEM generics, RadLex, LOINC, and core clinical terms
const BUILTIN_SEEDS = [
  // Indian OP Drug Brands & NLEM Generics (TREATMENT)
  ['Dolo 650', 'TREATMENT', 'Dolo 650', 'NLEM', 'NLEM-PCM-650'],
  ['Dolo', 'TREATMENT', 'Dolo 650', 'NLEM', 'NLEM-PCM-650'],
  ['Pan 40', 'TREATMENT', 'Pan 40', 'NLEM', 'NLEM-PAN-40'],
  ['Pan-D', 'TREATMENT', 'Pan-D', 'NLEM', 'NLEM-PAND'],
  ['Pantocid', 'TREATMENT', 'Pantoprazole', 'NLEM', 'NLEM-PAN'],
  ['Augmentin 625', 'TREATMENT', 'Augmentin 625', 'NLEM', 'NLEM-AMOXCLAV-625'],
  ['Augmentin', 'TREATMENT', 'Augmentin', 'NLEM', 'NLEM-AMOXCLAV'],
  ['Azithral 500', 'TREATMENT', 'Azithral 500', 'NLEM', 'NLEM-AZI-500'],
  ['Azithral', 'TREATMENT', 'Azithral', 'NLEM', 'NLEM-AZI'],
  ['Telma 40', 'TREATMENT', 'Telma 40', 'NLEM', 'NLEM-TEL-40'],
  ['Telma', 'TREATMENT', 'Telmisartan', 'NLEM', 'NLEM-TEL'],
  ['Glycomet 500', 'TREATMENT', 'Glycomet 500', 'NLEM', 'NLEM-MET-500'],
  ['Glycomet', 'TREATMENT', 'Metformin', 'NLEM', 'NLEM-MET'],
  ['Atorva 20', 'TREATMENT', 'Atorva 20', 'NLEM', 'NLEM-ATOR-20'],
  ['Atorva', 'TREATMENT', 'Atorvastatin', 'NLEM', 'NLEM-ATOR'],
  ['Ecosprin 75', 'TREATMENT', 'Ecosprin 75', 'NLEM', 'NLEM-ASP-75'],
  ['Ecosprin', 'TREATMENT', 'Aspirin', 'NLEM', 'NLEM-ASP'],
  ['Montair LC', 'TREATMENT', 'Montair LC', 'NLEM', 'NLEM-MONTLC'],
  ['Shelcal 500', 'TREATMENT', 'Shelcal 500', 'NLEM', 'NLEM-CALD3'],
  ['Shelcal', 'TREATMENT', 'Shelcal 500', 'NLEM', 'NLEM-CALD3'],
  ['Becosules', 'TREATMENT', 'Becosules', 'NLEM', 'NLEM-VITBC'],
  ['Crocin', 'TREATMENT', 'Paracetamol', 'NLEM', 'NLEM-PCM'],
  ['Calpol', 'TREATMENT', 'Paracetamol', 'NLEM', 'NLEM-PCM'],
  ['Combiflam', 'TREATMENT', 'Combiflam', 'NLEM', 'NLEM-IBUPCM'],
  ['Zerodol P', 'TREATMENT', 'Zerodol P', 'NLEM', 'NLEM-ACEPCM'],
  ['Clopilet', 'TREATMENT', 'Clopidogrel', 'NLEM', 'NLEM-CLOP'],
  ['Thyronorm', 'TREATMENT', 'Levothyroxine', 'NLEM', 'NLEM-LEVO'],
  ['Eltroxin', 'TREATMENT', 'Levothyroxine', 'NLEM', 'NLEM-LEVO'],
  ['Asthalin', 'TREATMENT', 'Salbutamol', 'NLEM', 'NLEM-SALB'],
  ['Budecort', 'TREATMENT', 'Budesonide', 'NLEM', 'NLEM-BUD'],
  ['Ondem', 'TREATMENT', 'Ondansetron', 'NLEM', 'NLEM-OND'],
  ['Omez', 'TREATMENT', 'Omeprazole', 'NLEM', 'NLEM-OME'],
  ['Cetzine', 'TREATMENT', 'Cetirizine', 'NLEM', 'NLEM-CET'],
  ['Allegra', 'TREATMENT', 'Fexofenadine', 'NLEM', 'NLEM-FEX'],
  ['Amaryl', 'TREATMENT', 'Glimepiride', 'NLEM', 'NLEM-GLIM'],
  ['Rosuvas', 'TREATMENT', 'Rosuvastatin', 'NLEM', 'NLEM-ROSU'],
  ['Betaloc', 'TREATMENT', 'Metoprolol', 'NLEM', 'NLEM-METO'],
  ['Lasix', 'TREATMENT', 'Furosemide', 'NLEM', 'NLEM-FURO'],
  ['Aldactone', 'TREATMENT', 'Spironolactone', 'NLEM', 'NLEM-SPIR'],
  ['Moxikind CV', 'TREATMENT', 'Amoxicillin Clavulanate', 'NLEM', 'NLEM-AMOXCLAV'],
  ['Zifi 200', 'TREATMENT', 'Cefixime 200', 'NLEM', 'NLEM-CEFI'],
  ['Ciplox', 'TREATMENT', 'Ciprofloxacin', 'NLEM', 'NLEM-CIPR'],
  ['Flagyl', 'TREATMENT', 'Metronidazole', 'NLEM', 'NLEM-METRO'],
  ['Uprise D3', 'TREATMENT', 'Cholecalciferol', 'NLEM', 'NLEM-VITD3'],
  ['Electral', 'TREATMENT', 'Oral Rehydration Salts', 'NLEM', 'NLEM-ORS'],
  ['Paracetamol', 'TREATMENT', 'Paracetamol', 'NLEM', 'NLEM-PCM'],
  ['Acetaminophen', 'TREATMENT', 'Paracetamol', 'NLEM', 'NLEM-PCM'],
  ['Metformin', 'TREATMENT', 'Metformin', 'NLEM', 'NLEM-MET'],
  ['Amlodipine', 'TREATMENT', 'Amlodipine', 'NLEM', 'NLEM-AMLO'],
  ['Atorvastatin', 'TREATMENT', 'Atorvastatin', 'NLEM', 'NLEM-ATOR'],
  ['Rosuvastatin', 'TREATMENT', 'Rosuvastatin', 'NLEM', 'NLEM-ROSU'],
  ['Telmisartan', 'TREATMENT', 'Telmisartan', 'NLEM', 'NLEM-TEL'],
  ['Losartan', 'TREATMENT', 'Losartan', 'NLEM', 'NLEM-LOS'],
  ['Ramipril', 'TREATMENT', 'Ramipril', 'NLEM', 'NLEM-RAM'],
  ['Enalapril', 'TREATMENT', 'Enalapril', 'NLEM', 'NLEM-ENA'],
  ['Metoprolol', 'TREATMENT', 'Metoprolol', 'NLEM', 'NLEM-METO'],
  ['Atenolol', 'TREATMENT', 'Atenolol', 'NLEM', 'NLEM-ATE'],
  ['Bisoprolol', 'TREATMENT', 'Bisoprolol', 'NLEM', 'NLEM-BIS'],
  ['Carvedilol', 'TREATMENT', 'Carvedilol', 'NLEM', 'NLEM-CARV'],
  ['Aspirin', 'TREATMENT', 'Aspirin', 'NLEM', 'NLEM-ASP'],
  ['Clopidogrel', 'TREATMENT', 'Clopidogrel', 'NLEM', 'NLEM-CLOP'],
  ['Azithromycin', 'TREATMENT', 'Azithromycin', 'NLEM', 'NLEM-AZI'],
  ['Amoxicillin', 'TREATMENT', 'Amoxicillin', 'NLEM', 'NLEM-AMOX'],
  ['Clavulanic acid', 'TREATMENT', 'Clavulanic Acid', 'NLEM', 'NLEM-CLAV'],
  ['Amoxicillin clavulanate', 'TREATMENT', 'Amoxicillin Clavulanate', 'NLEM', 'NLEM-AMOXCLAV'],
  ['Cefixime', 'TREATMENT', 'Cefixime', 'NLEM', 'NLEM-CEFI'],
  ['Ceftriaxone', 'TREATMENT', 'Ceftriaxone', 'NLEM', 'NLEM-CEFT'],
  ['Ciprofloxacin', 'TREATMENT', 'Ciprofloxacin', 'NLEM', 'NLEM-CIPR'],
  ['Levofloxacin', 'TREATMENT', 'Levofloxacin', 'NLEM', 'NLEM-LEVOFLOX'],
  ['Doxycycline', 'TREATMENT', 'Doxycycline', 'NLEM', 'NLEM-DOXY'],
  ['Metronidazole', 'TREATMENT', 'Metronidazole', 'NLEM', 'NLEM-METRO'],
  ['Pantoprazole', 'TREATMENT', 'Pantoprazole', 'NLEM', 'NLEM-PAN'],
  ['Omeprazole', 'TREATMENT', 'Omeprazole', 'NLEM', 'NLEM-OME'],
  ['Rabeprazole', 'TREATMENT', 'Rabeprazole', 'NLEM', 'NLEM-RAB'],
  ['Domperidone', 'TREATMENT', 'Domperidone', 'NLEM', 'NLEM-DOM'],
  ['Ondansetron', 'TREATMENT', 'Ondansetron', 'NLEM', 'NLEM-OND'],
  ['Cetirizine', 'TREATMENT', 'Cetirizine', 'NLEM', 'NLEM-CET'],
  ['Levocetirizine', 'TREATMENT', 'Levocetirizine', 'NLEM', 'NLEM-LCET'],
  ['Montelukast', 'TREATMENT', 'Montelukast', 'NLEM', 'NLEM-MONT'],
  ['Fexofenadine', 'TREATMENT', 'Fexofenadine', 'NLEM', 'NLEM-FEX'],
  ['Salbutamol', 'TREATMENT', 'Salbutamol', 'NLEM', 'NLEM-SALB'],
  ['Budesonide', 'TREATMENT', 'Budesonide', 'NLEM', 'NLEM-BUD'],
  ['Prednisone', 'TREATMENT', 'Prednisone', 'NLEM', 'NLEM-PRED'],
  ['Prednisolone', 'TREATMENT', 'Prednisolone', 'NLEM', 'NLEM-PREDS'],
  ['Dexamethasone', 'TREATMENT', 'Dexamethasone', 'NLEM', 'NLEM-DEX'],
  ['Ibuprofen', 'TREATMENT', 'Ibuprofen', 'NLEM', 'NLEM-IBU'],
  ['Diclofenac', 'TREATMENT', 'Diclofenac', 'NLEM', 'NLEM-DIC'],
  ['Aceclofenac', 'TREATMENT', 'Aceclofenac', 'NLEM', 'NLEM-ACE'],
  ['Glimepiride', 'TREATMENT', 'Glimepiride', 'NLEM', 'NLEM-GLIM'],
  ['Sitagliptin', 'TREATMENT', 'Sitagliptin', 'NLEM', 'NLEM-SITA'],
  ['Insulin', 'TREATMENT', 'Insulin', 'NLEM', 'NLEM-INS'],
  ['Levothyroxine', 'TREATMENT', 'Levothyroxine', 'NLEM', 'NLEM-LEVO'],
  ['Folic acid', 'TREATMENT', 'Folic Acid', 'NLEM', 'NLEM-FOL'],
  ['Ferrous ascorbate', 'TREATMENT', 'Ferrous Ascorbate', 'NLEM', 'NLEM-FE'],
  ['Cholecalciferol', 'TREATMENT', 'Cholecalciferol', 'NLEM', 'NLEM-VITD3'],
  ['Levetiracetam', 'TREATMENT', 'Levetiracetam', 'NLEM', 'NLEM-LEV'],
  ['Carbamazepine', 'TREATMENT', 'Carbamazepine', 'NLEM', 'NLEM-CBZ'],
  ['Gabapentin', 'TREATMENT', 'Gabapentin', 'NLEM', 'NLEM-GABA'],
  ['Pregabalin', 'TREATMENT', 'Pregabalin', 'NLEM', 'NLEM-PREG'],
  ['Warfarin', 'TREATMENT', 'Warfarin', 'NLEM', 'NLEM-WAR'],
  ['Apixaban', 'TREATMENT', 'Apixaban', 'NLEM', 'NLEM-API'],
  ['Furosemide', 'TREATMENT', 'Furosemide', 'NLEM', 'NLEM-FURO'],
  ['Spironolactone', 'TREATMENT', 'Spironolactone', 'NLEM', 'NLEM-SPIR'],
  ['Penicillin', 'TREATMENT', 'Penicillin', 'NLEM', 'NLEM-PEN'],
  ['Sulfa drugs', 'TREATMENT', 'Sulfonamides', 'NLEM', 'NLEM-SULFA'],
  ['NSAIDs', 'TREATMENT', 'NSAIDs', 'NLEM', 'NLEM-NSAID'],

  // RadLex Radiology Findings (PROBLEM)
  ['pleural effusion', 'PROBLEM', 'pleural effusion', 'RadLex', 'RID34539'],
  ['pleural effusions', 'PROBLEM', 'pleural effusion', 'RadLex', 'RID34539'],
  ['pneumothorax', 'PROBLEM', 'pneumothorax', 'RadLex', 'RID5352'],
  ['hydropneumothorax', 'PROBLEM', 'hydropneumothorax', 'RadLex', 'RID34542'],
  ['atelectasis', 'PROBLEM', 'atelectasis', 'RadLex', 'RID28493'],
  ['cardiomegaly', 'PROBLEM', 'cardiomegaly', 'RadLex', 'RID5222'],
  ['bronchiectasis', 'PROBLEM', 'bronchiectasis', 'RadLex', 'RID28505'],
  ['emphysema', 'PROBLEM', 'emphysema', 'RadLex', 'RID4799'],
  ['pneumonia', 'PROBLEM', 'pneumonia', 'RadLex', 'RID5350'],
  ['consolidation', 'PROBLEM', 'consolidation', 'RadLex', 'RID43255'],
  ['pulmonary edema', 'PROBLEM', 'pulmonary edema', 'RadLex', 'RID28498'],
  ['interstitial thickening', 'PROBLEM', 'interstitial thickening', 'RadLex', 'RID43256'],
  ['perihilar congestion', 'PROBLEM', 'perihilar congestion', 'RadLex', 'RID39022'],
  ['subcarinal lymphadenopathy', 'PROBLEM', 'subcarinal lymphadenopathy', 'RadLex', 'RID38780'],
  ['mediastinal lymphadenopathy', 'PROBLEM', 'mediastinal lymphadenopathy', 'RadLex', 'RID38780'],
  ['lymphadenopathy', 'PROBLEM', 'lymphadenopathy', 'RadLex', 'RID38780'],
  ['hepatomegaly', 'PROBLEM', 'hepatomegaly', 'RadLex', 'RID34252'],
  ['hepatosteatosis', 'PROBLEM', 'hepatosteatosis', 'RadLex', 'RID5129'],
  ['fatty liver', 'PROBLEM', 'hepatosteatosis', 'RadLex', 'RID5129'],
  ['splenomegaly', 'PROBLEM', 'splenomegaly', 'RadLex', 'RID34258'],
  ['hepatosplenomegaly', 'PROBLEM', 'hepatosplenomegaly', 'RadLex', 'RID34259'],
  ['cholelithiasis', 'PROBLEM', 'cholelithiasis', 'RadLex', 'RID4956'],
  ['cholecystitis', 'PROBLEM', 'cholecystitis', 'RadLex', 'RID34232'],
  ['hydronephrosis', 'PROBLEM', 'hydronephrosis', 'RadLex', 'RID34389'],
  ['nephrolithiasis', 'PROBLEM', 'nephrolithiasis', 'RadLex', 'RID4955'],
  ['pneumoperitoneum', 'PROBLEM', 'pneumoperitoneum', 'RadLex', 'RID5351'],
  ['subarachnoid hemorrhage', 'PROBLEM', 'subarachnoid hemorrhage', 'RadLex', 'RID4701'],
  ['subdural hematoma', 'PROBLEM', 'subdural hematoma', 'RadLex', 'RID4702'],
  ['hydrocephalus', 'PROBLEM', 'hydrocephalus', 'RadLex', 'RID4898'],
  ['osteophyte', 'PROBLEM', 'osteophyte', 'RadLex', 'RID4995'],
  ['osteophytes', 'PROBLEM', 'osteophyte', 'RadLex', 'RID4995'],
  ['spondylosis', 'PROBLEM', 'spondylosis', 'RadLex', 'RID5023'],
  ['spondylolisthesis', 'PROBLEM', 'spondylolisthesis', 'RadLex', 'RID5021'],
  ['disc desiccation', 'PROBLEM', 'disc desiccation', 'RadLex', 'RID4990'],
  ['disc bulge', 'PROBLEM', 'disc bulge', 'RadLex', 'RID4991'],
  ['disc herniation', 'PROBLEM', 'disc herniation', 'RadLex', 'RID4992'],
  ['metastasis', 'PROBLEM', 'metastasis', 'RadLex', 'RID5231'],
  ['metastases', 'PROBLEM', 'metastasis', 'RadLex', 'RID5231'],
  ['hemangioma', 'PROBLEM', 'hemangioma', 'RadLex', 'RID4003'],
  ['fracture', 'PROBLEM', 'fracture', 'RadLex', 'RID4650'],
  ['calcification', 'PROBLEM', 'calcification', 'RadLex', 'RID5196'],
  ['costophrenic angle blunting', 'PROBLEM', 'costophrenic angle blunting', 'RadLex', 'RID34540'],
  ['pericardial effusion', 'PROBLEM', 'pericardial effusion', 'RadLex', 'RID34536'],
  ['ascites', 'PROBLEM', 'ascites', 'RadLex', 'RID1541'],
  ['aortic aneurysm', 'PROBLEM', 'aortic aneurysm', 'RadLex', 'RID4730'],
  ['pulmonary embolism', 'PROBLEM', 'pulmonary embolism', 'RadLex', 'RID4801'],

  // RadLex Anatomy (ANATOMY)
  ['costophrenic angle', 'ANATOMY', 'costophrenic angle', 'RadLex', 'RID1342'],
  ['costophrenic angles', 'ANATOMY', 'costophrenic angle', 'RadLex', 'RID1342'],
  ['costophrenic', 'ANATOMY', 'costophrenic', 'RadLex', 'RID1342'],
  ['lung base', 'ANATOMY', 'lung base', 'RadLex', 'RID1303'],
  ['lung bases', 'ANATOMY', 'lung base', 'RadLex', 'RID1303'],
  ['lung', 'ANATOMY', 'lung', 'RadLex', 'RID1301'],
  ['lungs', 'ANATOMY', 'lung', 'RadLex', 'RID1301'],
  ['pleural space', 'ANATOMY', 'pleural space', 'RadLex', 'RID1362'],
  ['mediastinum', 'ANATOMY', 'mediastinum', 'RadLex', 'RID1384'],
  ['mediastinal', 'ANATOMY', 'mediastinum', 'RadLex', 'RID1384'],
  ['subcarinal', 'ANATOMY', 'subcarinal', 'RadLex', 'RID28735'],
  ['paratracheal', 'ANATOMY', 'paratracheal', 'RadLex', 'RID28734'],
  ['perihilar', 'ANATOMY', 'perihilar', 'RadLex', 'RID28732'],
  ['heart', 'ANATOMY', 'heart', 'RadLex', 'RID1385'],
  ['liver', 'ANATOMY', 'liver', 'RadLex', 'RID58'],
  ['spleen', 'ANATOMY', 'spleen', 'RadLex', 'RID86'],
  ['gallbladder', 'ANATOMY', 'gallbladder', 'RadLex', 'RID187'],
  ['kidney', 'ANATOMY', 'kidney', 'RadLex', 'RID205'],
  ['kidneys', 'ANATOMY', 'kidney', 'RadLex', 'RID205'],
  ['pancreas', 'ANATOMY', 'pancreas', 'RadLex', 'RID170'],
  ['prostate', 'ANATOMY', 'prostate', 'RadLex', 'RID343'],
  ['brain', 'ANATOMY', 'brain', 'RadLex', 'RID6434'],
  ['cervical spine', 'ANATOMY', 'cervical spine', 'RadLex', 'RID7741'],
  ['thoracic spine', 'ANATOMY', 'thoracic spine', 'RadLex', 'RID7742'],
  ['lumbar spine', 'ANATOMY', 'lumbar spine', 'RadLex', 'RID7743'],
  ['ileum', 'ANATOMY', 'ileum', 'RadLex', 'RID144'],
  ['ilium', 'ANATOMY', 'ilium', 'RadLex', 'RID2469'],
  ['acetabulum', 'ANATOMY', 'acetabulum', 'RadLex', 'RID2511'],
  ['meniscus', 'ANATOMY', 'meniscus', 'RadLex', 'RID2779'],
  ['mitral valve', 'ANATOMY', 'mitral valve', 'RadLex', 'RID1396'],
  ['aortic valve', 'ANATOMY', 'aortic valve', 'RadLex', 'RID1398'],
  ['coronary artery', 'ANATOMY', 'coronary artery', 'RadLex', 'RID475'],

  // LOINC Labs & Clinical Tests (TEST)
  ['complete blood count', 'TEST', 'Complete Blood Count (CBC)', 'LOINC', '58410-2'],
  ['cbc', 'TEST', 'Complete Blood Count (CBC)', 'LOINC', '58410-2'],
  ['cbp', 'TEST', 'Complete Blood Count (CBC)', 'LOINC', '58410-2'],
  ['hemoglobin', 'TEST', 'Hemoglobin (Hb)', 'LOINC', '718-7'],
  ['Hb', 'TEST', 'Hemoglobin (Hb)', 'LOINC', '718-7'],
  ['hba1c', 'TEST', 'Glycated Hemoglobin (HbA1c)', 'LOINC', '4548-4'],
  ['hb a1c', 'TEST', 'Glycated Hemoglobin (HbA1c)', 'LOINC', '4548-4'],
  ['glycated hemoglobin', 'TEST', 'Glycated Hemoglobin (HbA1c)', 'LOINC', '4548-4'],
  ['fasting blood sugar', 'TEST', 'Fasting Blood Sugar (FBS)', 'LOINC', '1558-6'],
  ['fbs', 'TEST', 'Fasting Blood Sugar (FBS)', 'LOINC', '1558-6'],
  ['post prandial blood sugar', 'TEST', 'Post Prandial Blood Sugar (PPBS)', 'LOINC', '1521-4'],
  ['ppbs', 'TEST', 'Post Prandial Blood Sugar (PPBS)', 'LOINC', '1521-4'],
  ['random blood sugar', 'TEST', 'Random Blood Sugar (RBS)', 'LOINC', '2339-0'],
  ['rbs', 'TEST', 'Random Blood Sugar (RBS)', 'LOINC', '2339-0'],
  ['lipid profile', 'TEST', 'Lipid Profile', 'LOINC', '57698-3'],
  ['liver function test', 'TEST', 'Liver Function Test (LFT)', 'LOINC', '24325-3'],
  ['lft', 'TEST', 'Liver Function Test (LFT)', 'LOINC', '24325-3'],
  ['renal function test', 'TEST', 'Renal Function Test (RFT)', 'LOINC', '24362-6'],
  ['rft', 'TEST', 'Renal Function Test (RFT)', 'LOINC', '24362-6'],
  ['kft', 'TEST', 'Renal Function Test (RFT)', 'LOINC', '24362-6'],
  ['serum creatinine', 'TEST', 'Serum Creatinine', 'LOINC', '2160-0'],
  ['creatinine', 'TEST', 'Serum Creatinine', 'LOINC', '2160-0'],
  ['serum electrolytes', 'TEST', 'Serum Electrolytes', 'LOINC', '24326-1'],
  ['thyroid profile', 'TEST', 'Thyroid Profile (T3, T4, TSH)', 'LOINC', '24348-5'],
  ['tft', 'TEST', 'Thyroid Profile (T3, T4, TSH)', 'LOINC', '24348-5'],
  ['tsh', 'TEST', 'TSH', 'LOINC', '3016-3'],
  ['c-reactive protein', 'TEST', 'C-Reactive Protein (CRP)', 'LOINC', '1988-5'],
  ['crp', 'TEST', 'C-Reactive Protein (CRP)', 'LOINC', '1988-5'],
  ['esr', 'TEST', 'Erythrocyte Sedimentation Rate (ESR)', 'LOINC', '4537-7'],
  ['troponin i', 'TEST', 'Troponin I', 'LOINC', '10839-9'],
  ['troponin', 'TEST', 'Troponin', 'LOINC', '6598-7'],
  ['d-dimer', 'TEST', 'D-Dimer', 'LOINC', '48065-7'],
  ['urine routine', 'TEST', 'Urine Routine Examination', 'LOINC', '24356-8'],
  ['urine culture', 'TEST', 'Urine Culture & Sensitivity', 'LOINC', '630-4'],
  ['dengue ns1', 'TEST', 'Dengue NS1 Antigen', 'LOINC', '75377-2'],
  ['malaria antigen', 'TEST', 'Malaria Antigen Test', 'LOINC', '51587-4'],
  ['widal test', 'TEST', 'Widal Test', 'LOINC', '22577-1'],
  ['electrocardiogram', 'TEST', 'Electrocardiogram (ECG)', 'LOINC', '11524-6'],
  ['ecg', 'TEST', 'Electrocardiogram (ECG)', 'LOINC', '11524-6'],
  ['ekg', 'TEST', 'Electrocardiogram (ECG)', 'LOINC', '11524-6'],
  ['echocardiogram', 'TEST', '2D Echocardiogram', 'LOINC', '42148-7'],
  ['2d echo', 'TEST', '2D Echocardiogram', 'LOINC', '42148-7'],
  ['chest x-ray', 'TEST', 'X-Ray Chest PA View', 'LOINC', '30746-2'],
  ['x-ray chest', 'TEST', 'X-Ray Chest PA View', 'LOINC', '30746-2'],
  ['cxr', 'TEST', 'X-Ray Chest PA View', 'LOINC', '30746-2'],
  ['ultrasound abdomen', 'TEST', 'Ultrasound Abdomen & Pelvis', 'LOINC', '24558-9'],
  ['usg abdomen', 'TEST', 'Ultrasound Abdomen & Pelvis', 'LOINC', '24558-9'],
  ['ct brain', 'TEST', 'CT Brain', 'LOINC', '24725-4'],
  ['ct chest', 'TEST', 'CT Chest', 'LOINC', '24627-2'],
  ['mri brain', 'TEST', 'MRI Brain', 'LOINC', '24590-2'],
  ['mri spine', 'TEST', 'MRI Spine', 'LOINC', '24604-1'],
  ['ctpa', 'TEST', 'CT Pulmonary Angiogram', 'LOINC', '44136-0'],
  ['treadmill test', 'TEST', 'Treadmill Test (TMT)', 'LOINC', '18752-6'],
  ['tmt', 'TEST', 'Treadmill Test (TMT)', 'LOINC', '18752-6'],
  ['ogtt', 'TEST', 'Oral Glucose Tolerance Test (OGTT)', 'LOINC', '14768-6'],
  ['serum ferritin', 'TEST', 'Serum Ferritin', 'LOINC', '2276-4'],
  ['vitamin b12', 'TEST', 'Vitamin B12', 'LOINC', '2132-9'],

  // Common Clinical Problems / Symptoms (PROBLEM)
  ['hypertension', 'PROBLEM', 'hypertension', 'ICD-10', 'I10'],
  ['essential hypertension', 'PROBLEM', 'Essential Hypertension', 'ICD-10', 'I10'],
  ['hypotension', 'PROBLEM', 'hypotension', 'ICD-10', 'I95.9'],
  ['diabetes mellitus', 'PROBLEM', 'diabetes mellitus', 'ICD-10', 'E11.9'],
  ['type 2 diabetes mellitus', 'PROBLEM', 'Type 2 Diabetes Mellitus', 'ICD-10', 'E11.9'],
  ['type 2 diabetes', 'PROBLEM', 'Type 2 Diabetes Mellitus', 'ICD-10', 'E11.9'],
  ['gestational diabetes', 'PROBLEM', 'Gestational Diabetes Mellitus', 'ICD-10', 'O24.4'],
  ['fever', 'PROBLEM', 'fever', 'ICD-10', 'R50.9'],
  ['cough', 'PROBLEM', 'cough', 'ICD-10', 'R05'],
  ['dry cough', 'PROBLEM', 'dry cough', 'ICD-10', 'R05'],
  ['productive cough', 'PROBLEM', 'productive cough', 'ICD-10', 'R05'],
  ['headache', 'PROBLEM', 'headache', 'ICD-10', 'R51'],
  ['migraine', 'PROBLEM', 'migraine', 'ICD-10', 'G43.9'],
  ['sore throat', 'PROBLEM', 'sore throat', 'ICD-10', 'J02.9'],
  ['tonsillitis', 'PROBLEM', 'tonsillitis', 'ICD-10', 'J03.9'],
  ['pharyngitis', 'PROBLEM', 'pharyngitis', 'ICD-10', 'J02.9'],
  ['bronchitis', 'PROBLEM', 'bronchitis', 'ICD-10', 'J20.9'],
  ['asthma', 'PROBLEM', 'asthma', 'ICD-10', 'J45.9'],
  ['bronchial asthma', 'PROBLEM', 'Bronchial Asthma', 'ICD-10', 'J45.9'],
  ['chest pain', 'PROBLEM', 'chest pain', 'ICD-10', 'R07.9'],
  ['dyspnea', 'PROBLEM', 'dyspnea', 'ICD-10', 'R06.0'],
  ['shortness of breath', 'PROBLEM', 'shortness of breath', 'ICD-10', 'R06.0'],
  ['palpitations', 'PROBLEM', 'palpitations', 'ICD-10', 'R00.2'],
  ['dizziness', 'PROBLEM', 'dizziness', 'ICD-10', 'R42'],
  ['fatigue', 'PROBLEM', 'fatigue', 'ICD-10', 'R53.8'],
  ['abdominal pain', 'PROBLEM', 'abdominal pain', 'ICD-10', 'R10.9'],
  ['nausea', 'PROBLEM', 'nausea', 'ICD-10', 'R11.0'],
  ['vomiting', 'PROBLEM', 'vomiting', 'ICD-10', 'R11.1'],
  ['diarrhea', 'PROBLEM', 'diarrhea', 'ICD-10', 'R19.7'],
  ['gastroenteritis', 'PROBLEM', 'gastroenteritis', 'ICD-10', 'A09'],
  ['gastritis', 'PROBLEM', 'gastritis', 'ICD-10', 'K29.7'],
  ['pedal edema', 'PROBLEM', 'pedal edema', 'ICD-10', 'R60.0'],
  ['burning micturition', 'PROBLEM', 'burning micturition', 'ICD-10', 'R30.0'],
  ['urinary tract infection', 'PROBLEM', 'Urinary Tract Infection', 'ICD-10', 'N39.0'],
  ['uti', 'PROBLEM', 'Urinary Tract Infection', 'ICD-10', 'N39.0'],
  ['back pain', 'PROBLEM', 'back pain', 'ICD-10', 'M54.9'],
  ['low back pain', 'PROBLEM', 'Low Back Pain', 'ICD-10', 'M54.5'],
  ['joint pain', 'PROBLEM', 'joint pain', 'ICD-10', 'M25.5'],
  ['osteoarthritis', 'PROBLEM', 'osteoarthritis', 'ICD-10', 'M19.9'],
  ['anemia', 'PROBLEM', 'anemia', 'ICD-10', 'D64.9'],
  ['hypothyroidism', 'PROBLEM', 'hypothyroidism', 'ICD-10', 'E03.9'],
  ['hyperthyroidism', 'PROBLEM', 'hyperthyroidism', 'ICD-10', 'E05.9'],
  ['hyperlipidemia', 'PROBLEM', 'hyperlipidemia', 'ICD-10', 'E78.5'],
  ['dyslipidemia', 'PROBLEM', 'dyslipidemia', 'ICD-10', 'E78.5'],
  ['angina', 'PROBLEM', 'angina', 'ICD-10', 'I20.9'],
  ['coronary artery disease', 'PROBLEM', 'Coronary Artery Disease', 'ICD-10', 'I25.1'],
  ['myocardial infarction', 'PROBLEM', 'myocardial infarction', 'ICD-10', 'I21.9'],
  ['atrial fibrillation', 'PROBLEM', 'atrial fibrillation', 'ICD-10', 'I48.9'],
  ['tachycardia', 'PROBLEM', 'tachycardia', 'ICD-10', 'R00.0'],
  ['bradycardia', 'PROBLEM', 'bradycardia', 'ICD-10', 'R00.1'],
  ['allergic rhinitis', 'PROBLEM', 'Allergic Rhinitis', 'ICD-10', 'J30.9'],
  ['preeclampsia', 'PROBLEM', 'preeclampsia', 'ICD-10', 'O14.9'],
  ['eclampsia', 'PROBLEM', 'eclampsia', 'ICD-10', 'O15.9'],
  ['oligohydramnios', 'PROBLEM', 'oligohydramnios', 'ICD-10', 'O41.0'],
  ['polyhydramnios', 'PROBLEM', 'polyhydramnios', 'ICD-10', 'O40'],
  ['endometriosis', 'PROBLEM', 'endometriosis', 'ICD-10', 'N80.9'],
  ['leiomyoma', 'PROBLEM', 'leiomyoma', 'ICD-10', 'D25.9'],
  ['radiculopathy', 'PROBLEM', 'radiculopathy', 'ICD-10', 'M54.1'],
  ['neuropathy', 'PROBLEM', 'neuropathy', 'ICD-10', 'G62.9'],
  ['encephalopathy', 'PROBLEM', 'encephalopathy', 'ICD-10', 'G93.4'],
  ['meningitis', 'PROBLEM', 'meningitis', 'ICD-10', 'G03.9'],
  ['parkinsonism', 'PROBLEM', 'parkinsonism', 'ICD-10', 'G20'],
  ['hyperkalemia', 'PROBLEM', 'hyperkalemia', 'ICD-10', 'E87.5'],
  ['hypokalemia', 'PROBLEM', 'hypokalemia', 'ICD-10', 'E87.6'],
  ['hyperglycemia', 'PROBLEM', 'hyperglycemia', 'ICD-10', 'R73.9'],
  ['hypoglycemia', 'PROBLEM', 'hypoglycemia', 'ICD-10', 'E16.2'],
  ['peanuts', 'PROBLEM', 'Peanuts'],
  ['latex', 'PROBLEM', 'Latex'],
  ['dust', 'PROBLEM', 'Dust'],
];

function tokenizeLowerWithSpans(text) {
  const tokens = [];
  const raw = String(text ?? '');
  TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = TOKEN_RE.exec(raw)) !== null) {
    tokens.push({
      raw: m[0],
      lower: m[0].toLowerCase(),
      start: m.index,
      end: m.index + m[0].length,
    });
  }
  return tokens;
}

function tokenizeLowerStrings(phrase) {
  const out = [];
  const raw = String(phrase ?? '');
  TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = TOKEN_RE.exec(raw)) !== null) {
    out.push(m[0].toLowerCase());
  }
  return out;
}

function inferEntityTypeFromTerm(term, packKey = '') {
  const t = String(term || '').trim();
  const lower = t.toLowerCase();
  if (TEST_KEYWORD_RE.test(lower) || TEST_SUFFIX_RE.test(lower)) return 'TEST';
  if (ANATOMY_KEYWORD_RE.test(lower)) return 'ANATOMY';
  if (DRUG_SUFFIX_RE.test(lower) || PROCEDURE_SUFFIX_RE.test(lower) || packKey === 'indian-pharma') {
    return 'TREATMENT';
  }
  return 'PROBLEM';
}

function stripProductForms(name) {
  return String(name || '')
    .replace(FORM_WORDS_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function createTrieNode() {
  return { children: new Map(), entry: null };
}

function isTokenSequenceSafe(tokens, rawTerm) {
  if (!tokens || tokens.length === 0) return false;
  if (tokens.length === 1) {
    const t = tokens[0];
    if (t.length < 2) return false;
    if (GAZETTEER_STOPWORDS.has(t)) return false;
    // Reject bare numbers
    if (/^\d+(?:\.\d+)?$/.test(t)) return false;
    // Short 2-char token is safe only if it's a known uppercase acronym
    if (t.length === 2 && !CASE_SENSITIVE_SHORT_ACRONYMS.has(t) && !/^[A-Z]{2}$/.test(String(rawTerm || '').trim())) {
      return false;
    }
  }
  return true;
}

/**
 * Compiles a normalized lowercase token-trie longest-match clinical gazetteer.
 * Runs in single-digit milliseconds to build and < 1 ms per chunk to scan.
 */
export function buildClinicalGazetteer({ masterBundle = null, terminologyBundle = null, extraTerms = [] } = {}) {
  const root = createTrieNode();
  let termCount = 0;

  const insertTerm = (rawPhrase, entry, { overwrite = false } = {}) => {
    const phrase = String(rawPhrase || '').trim();
    if (!phrase || phrase.length < 2) return;
    const tokens = tokenizeLowerStrings(phrase);
    if (!isTokenSequenceSafe(tokens, phrase)) return;

    let node = root;
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      let next = node.children.get(tok);
      if (!next) {
        next = createTrieNode();
        node.children.set(tok, next);
      }
      node = next;
    }

    const requireExactUpper =
      tokens.length === 1 && CASE_SENSITIVE_SHORT_ACRONYMS.has(tokens[0]);

    if (!node.entry || overwrite) {
      if (!node.entry) termCount++;
      node.entry = {
        type: entry.type || 'PROBLEM',
        canonical: entry.canonical || phrase,
        code: entry.code || undefined,
        codeSystem: entry.codeSystem || undefined,
        confidence: typeof entry.confidence === 'number' ? entry.confidence : 0.92,
        priority: entry.priority ?? 1,
        requireExactUpper,
      };
    } else if ((entry.priority ?? 1) > (node.entry.priority ?? 1)) {
      node.entry = {
        ...node.entry,
        ...entry,
        requireExactUpper: node.entry.requireExactUpper || requireExactUpper,
      };
    } else if (!node.entry.code && entry.code) {
      node.entry.code = entry.code;
      node.entry.codeSystem = entry.codeSystem;
    }
  };

  // 1. Built-in Indian brands, NLEM generics, RadLex findings/anatomy, LOINC labs
  for (const [term, type, canonical, codeSystem, code] of BUILTIN_SEEDS) {
    insertTerm(term, {
      type,
      canonical,
      code,
      codeSystem,
      confidence: 0.92,
      priority: 1,
    });
  }

  // 2. Synced OneHealth Master Catalogs (higher priority than built-in seeds for canonical & codes)
  if (masterBundle && typeof masterBundle === 'object') {
    for (const item of masterBundle.prescriptions || []) {
      if (!item?.name) continue;
      const baseEntry = {
        type: 'TREATMENT',
        canonical: item.name,
        code: item.code || undefined,
        codeSystem: item.code ? 'OneHealth-Rx' : undefined,
        confidence: 0.95,
        priority: 3,
      };
      insertTerm(item.name, baseEntry, { overwrite: true });
      const stripped = stripProductForms(item.name);
      if (stripped && stripped.length >= 4) {
        // Strip dosage unit ("mg", "mcg", "ml", "gm", "iu") so "Dolo 650" matches without consuming "mg"
        const withoutUnit = stripped.replace(/\b(\d+(?:\.\d+)?)\s*(?:mg|mcg|ml|gm|g|iu)\b/gi, '$1').replace(/\s+/g, ' ').trim();
        if (withoutUnit && withoutUnit.length >= 4) {
          insertTerm(withoutUnit, baseEntry, { overwrite: true });
        } else {
          insertTerm(stripped, baseEntry, { overwrite: true });
        }
        const brandOnly = stripped.replace(/\b\d+(?:\.\d+)?\s*(?:mg|mcg|ml|gm|g|iu)?\b/gi, '').replace(/\s+/g, ' ').trim();
        if (brandOnly && brandOnly.length >= 4 && !brandOnly.includes(' ')) {
          insertTerm(brandOnly, baseEntry);
        }
      }
      if (item.moleculeNames) {
        for (const mol of String(item.moleculeNames).split(/\+|,|\/|&/)) {
          const molClean = stripProductForms(mol).replace(/\b\d+(?:\.\d+)?\s*(?:mg|mcg|ml|gm|g|iu)\b/gi, '').replace(/\s+/g, ' ').trim();
          if (molClean.length >= 4) {
            insertTerm(molClean, { ...baseEntry, canonical: molClean, priority: 2 });
          }
        }
      }
      if (item.genericName) {
        insertTerm(item.genericName, { ...baseEntry, canonical: item.genericName, priority: 2 });
      }
      for (const alias of item.aliases || []) {
        insertTerm(alias, baseEntry);
      }
    }

    for (const item of masterBundle.investigations || []) {
      if (!item?.name) continue;
      const invEntry = {
        type: 'TEST',
        canonical: item.name,
        code: item.code || undefined,
        codeSystem: item.loincCode ? 'LOINC' : item.code ? 'OneHealth-Lab' : undefined,
        confidence: 0.95,
        priority: 3,
      };
      insertTerm(item.name, invEntry, { overwrite: true });
      const noParen = String(item.name).replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
      if (noParen && noParen.length >= 3) {
        insertTerm(noParen, invEntry);
      }
      const parenMatches = String(item.name).matchAll(/\(([^)]+)\)/g);
      for (const pm of parenMatches) {
        const inner = pm[1].trim();
        if (inner.length >= 2 && inner.length <= 12) {
          insertTerm(inner, invEntry);
        }
      }
      for (const alias of item.aliases || []) {
        insertTerm(alias, invEntry);
      }
    }

    for (const item of masterBundle.diagnoses || []) {
      if (!item?.name) continue;
      const diagEntry = {
        type: 'PROBLEM',
        canonical: item.name,
        code: item.code || undefined,
        codeSystem: item.code ? 'ICD-10' : undefined,
        confidence: 0.95,
        priority: 3,
      };
      insertTerm(item.name, diagEntry, { overwrite: true });
      for (const alias of item.aliases || []) {
        // Avoid generic 2-3 char English collision like "age" unless explicit uppercase
        if (String(alias).trim().toLowerCase() === 'age') continue;
        insertTerm(alias, diagEntry);
      }
    }

    for (const item of masterBundle.complaints || []) {
      if (!item?.name) continue;
      insertTerm(item.name, {
        type: 'PROBLEM',
        canonical: item.name,
        code: item.code || undefined,
        codeSystem: item.code ? 'OneHealth-Complaint' : undefined,
        confidence: 0.92,
        priority: 2,
      });
    }

    for (const item of masterBundle.allergies || []) {
      if (!item?.name) continue;
      const lower = String(item.name).toLowerCase();
      const isDrug = /\b(?:penicillin|sulfa|aspirin|nsaid|amoxicillin|ibuprofen|paracetamol|cephalosporin|ciprofloxacin|metronidazole|azithromycin)\b/.test(lower);
      insertTerm(item.name, {
        type: isDrug ? 'TREATMENT' : 'PROBLEM',
        canonical: item.name,
        code: item.code || undefined,
        codeSystem: item.code ? 'OneHealth-Allergy' : undefined,
        confidence: 0.93,
        priority: 2,
      });
    }
  }

  // 3. Active Specialty Terminology Packs
  if (terminologyBundle && typeof terminologyBundle === 'object') {
    for (const pack of terminologyBundle.packs || []) {
      if (!pack || pack.enabled === false || pack.enabled === 0) continue;
      const pk = pack.packKey || pack.pack_key || '';
      for (const pt of pack.promptTerms || pack.prompt_terms || []) {
        insertTerm(pt, {
          type: inferEntityTypeFromTerm(pt, pk),
          canonical: pt,
          confidence: 0.91,
          priority: 2,
        });
      }
      for (const ct of pack.canonicalTerms || []) {
        const term = typeof ct === 'string' ? ct : ct?.term || ct?.to;
        if (!term) continue;
        insertTerm(term, {
          type: ct?.type || inferEntityTypeFromTerm(term, pk),
          canonical: term,
          code: ct?.code,
          codeSystem: ct?.codeSystem,
          confidence: 0.92,
          priority: 2,
        });
      }
      for (const er of pack.exactRules || []) {
        const target = er?.to ?? er?.to_phrase;
        if (!target) continue;
        insertTerm(target, {
          type: er?.type || inferEntityTypeFromTerm(target, pk),
          canonical: target,
          confidence: 0.91,
          priority: 2,
        });
      }
    }

    for (const rule of terminologyBundle.rules || []) {
      if (!rule || rule.status === 'disabled') continue;
      const rt = rule.ruleType || rule.rule_type;
      if (rt !== 'canonical' && rt !== 'exact') continue;
      const pk = rule.packKey || rule.pack_key || '';
      const target = rule.to ?? rule.to_phrase ?? rule.from ?? rule.from_phrase;
      if (!target) continue;
      insertTerm(target, {
        type: rule.type || inferEntityTypeFromTerm(target, pk),
        canonical: target,
        code: rule.code,
        codeSystem: rule.codeSystem,
        confidence: 0.91,
        priority: 2,
      });
    }
  }

  // 4. Optional extra terms
  for (const extra of extraTerms || []) {
    if (!extra) continue;
    if (typeof extra === 'string') {
      insertTerm(extra, { type: inferEntityTypeFromTerm(extra), canonical: extra, confidence: 0.91, priority: 2 });
    } else if (typeof extra === 'object') {
      const phrase = extra.term || extra.text || extra.canonical;
      if (phrase) {
        insertTerm(
          phrase,
          {
            type: extra.type || inferEntityTypeFromTerm(phrase),
            canonical: extra.canonical || phrase,
            code: extra.code,
            codeSystem: extra.codeSystem,
            confidence: extra.confidence ?? 0.93,
            priority: 3,
          },
          { overwrite: true }
        );
      }
    }
  }

  return {
    root,
    termCount,
  };
}

/**
 * Scans `text` against a compiled clinical gazetteer using greedy longest-match token-trie traversal.
 * Runs in < 1 ms per clinical chunk.
 */
export function scanClinicalGazetteer(text, gazetteer) {
  const input = String(text ?? '');
  if (!input || !gazetteer?.root) return [];

  const tokens = tokenizeLowerWithSpans(input);
  if (tokens.length === 0) return [];

  const matches = [];
  let i = 0;

  while (i < tokens.length) {
    let node = gazetteer.root;
    let bestMatch = null;
    let bestEndTokIdx = -1;

    for (let j = i; j < tokens.length; j++) {
      if (j > i) {
        const between = input.slice(tokens[j - 1].end, tokens[j].start);
        // Never bridge across sentence/clause punctuation
        if (/[.,;:!?\n()[\]/]/.test(between)) break;
      }

      const next = node.children.get(tokens[j].lower);
      if (!next) break;
      node = next;

      if (node.entry) {
        if (node.entry.requireExactUpper) {
          const rawSpan = input.slice(tokens[i].start, tokens[j].end);
          if (rawSpan !== rawSpan.toUpperCase()) {
            continue;
          }
        }
        bestMatch = node.entry;
        bestEndTokIdx = j;
      }
    }

    if (bestMatch) {
      const start = tokens[i].start;
      const end = tokens[bestEndTokIdx].end;
      const hit = {
        text: input.slice(start, end),
        start,
        end,
        type: bestMatch.type,
        canonical: bestMatch.canonical,
        source: 'gazetteer',
        confidence: bestMatch.confidence,
      };
      if (bestMatch.code) hit.code = bestMatch.code;
      if (bestMatch.codeSystem) hit.codeSystem = bestMatch.codeSystem;
      matches.push(hit);
      i = bestEndTokIdx + 1;
    } else {
      i++;
    }
  }

  return matches;
}
