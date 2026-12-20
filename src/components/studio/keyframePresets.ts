import { originalPresetName, presetLabelText } from '@/i18n/presetLabel'
import type { KeyframeTag } from './h3TagCompiler'

export const expressionTags: readonly KeyframeTag[] = [
  { id: 'smile', label: originalPresetName('smile'), get displayLabel() { return presetLabelText('smile') }, directive: 'A small closed-mouth smile with relaxed eyebrows and warm eye contact.' },
  { id: 'surprise', label: originalPresetName('surprise'), get displayLabel() { return presetLabelText('surprise') }, directive: 'Lift both brows slightly and part the lips, with the gaze fixed just beside the camera.' },
  { id: 'thoughtful', label: originalPresetName('thoughtful'), get displayLabel() { return presetLabelText('thoughtful') }, directive: 'Lower the gaze to one side, with slightly drawn brows and lips at rest.' },
  { id: 'hesitant', label: originalPresetName('hesitant'), get displayLabel() { return presetLabelText('hesitant') }, directive: 'Glance sideways with gently pressed lips and a faint flush across the cheeks.' },
  { id: 'determined', label: originalPresetName('determined'), get displayLabel() { return presetLabelText('determined') }, directive: 'Look squarely ahead with steady eyes, lowered brows and a firm mouth.' },
  { id: 'laugh', label: originalPresetName('laugh'), get displayLabel() { return presetLabelText('laugh') }, directive: 'A natural open laugh, with raised cheeks and lightly crinkled eyes.' },
  { id: 'pout', label: originalPresetName('pout'), get displayLabel() { return presetLabelText('pout') }, directive: 'A slight pout and a sidelong glance, with one eyebrow gently drawn inward.' },
  { id: 'grief', label: originalPresetName('grief'), get displayLabel() { return presetLabelText('grief') }, directive: 'Raise the inner eyebrows and hold a thin glint of tears along the lower lids.' },
]

export const poseTags: readonly KeyframeTag[] = [
  { id: 'three-quarter', label: originalPresetName('threeQuarter'), get displayLabel() { return presetLabelText('threeQuarter') }, directive: 'Turn the head and torso 45 degrees, with both eyes visible and both arms relaxed.' },
  { id: 'seated', label: originalPresetName('seated'), get displayLabel() { return presetLabelText('seated') }, directive: 'Sit upright on a neutral low seat with both feet supported and hands resting naturally in the lap.' },
  { id: 'turn', label: originalPresetName('turn'), get displayLabel() { return presetLabelText('turn') }, directive: 'Show the body in a three-quarter back view while the character looks back over one shoulder.' },
  { id: 'walk', label: originalPresetName('walk'), get displayLabel() { return presetLabelText('walk') }, directive: 'Capture a single walking step with one foot bearing weight and the opposite arm swinging gently forward.' },
  { id: 'reach', label: originalPresetName('reach'), get displayLabel() { return presetLabelText('reach') }, directive: 'Reach forward with one relaxed open hand, keeping the other arm near the body and the torso balanced.' },
  { id: 'lean', label: originalPresetName('lean'), get displayLabel() { return presetLabelText('lean') }, directive: 'Lean forward slightly from the hips, with softly bent knees and hands relaxed at the sides.' },
]

export const framingTags: readonly KeyframeTag[] = [
  { id: 'close', label: originalPresetName('close'), get displayLabel() { return presetLabelText('close') }, directive: 'Frame a close-up on the face and shoulders, keeping the eyes sharp and the background softly readable.' },
  { id: 'medium', label: originalPresetName('medium'), get displayLabel() { return presetLabelText('medium') }, directive: 'Frame a waist-up medium shot at eye level. Keep the near hand and upper garment in view.' },
  { id: 'wide', label: originalPresetName('wide'), get displayLabel() { return presetLabelText('wide') }, directive: 'Frame the full figure from head to feet with enough space to read the surroundings and floor contact.' },
  { id: 'look-back', label: originalPresetName('lookBack'), get displayLabel() { return presetLabelText('lookBack') }, directive: 'Use a three-quarter medium shot as the character looks back over one shoulder toward the camera.' },
  { id: 'dialogue', label: originalPresetName('dialogue'), get displayLabel() { return presetLabelText('dialogue') }, directive: 'Frame a clear medium close-up, with the character facing slightly off-camera toward an unseen conversation partner.' },
  { id: 'backlight', label: originalPresetName('backlight'), get displayLabel() { return presetLabelText('backlight') }, directive: 'Frame a medium shot against the main light, with a defined rim on the hair and shoulders and enough bounce light to read the face and costume details.' },
]

export const settingTags: readonly KeyframeTag[] = [
  { id: 'window', label: originalPresetName('window'), get displayLabel() { return presetLabelText('window') }, directive: 'Set the scene beside a tall window with warm afternoon light crossing a quiet room from camera left.' },
  { id: 'station', label: originalPresetName('station'), get displayLabel() { return presetLabelText('station') }, directive: 'Set the scene under a covered station platform at night, with cold rain beyond the canopy and a warm lamp reflected on the wet pavement.' },
  { id: 'cafe', label: originalPresetName('cafe'), get displayLabel() { return presetLabelText('cafe') }, directive: 'Set the scene in a quiet corner café with dark wood tables, a street-facing window and soft overcast daylight.' },
  { id: 'garden', label: originalPresetName('garden'), get displayLabel() { return presetLabelText('garden') }, directive: 'Set the scene on a stone path in a walled garden at dusk. Cool sky light reaches the path while a single warm lantern lights the near wall.' },
]

export const clothingParts: readonly KeyframeTag[] = [
  { id: 'shirt', label: originalPresetName('shirt'), get displayLabel() { return presetLabelText('shirt') }, directive: 'a crisp white button-up shirt' },
  { id: 'cardigan', label: originalPresetName('cardigan'), get displayLabel() { return presetLabelText('cardigan') }, directive: 'a soft cream knitted cardigan' },
  { id: 'skirt', label: originalPresetName('skirt'), get displayLabel() { return presetLabelText('skirt') }, directive: 'a charcoal pleated skirt' },
  { id: 'trousers', label: originalPresetName('trousers'), get displayLabel() { return presetLabelText('trousers') }, directive: 'high-waisted straight-leg trousers' },
  { id: 'trench', label: originalPresetName('trench'), get displayLabel() { return presetLabelText('trench') }, directive: 'a belted beige trench coat' },
  { id: 'boots', label: originalPresetName('boots'), get displayLabel() { return presetLabelText('boots') }, directive: 'dark leather ankle boots' },
  { id: 'bow', label: originalPresetName('bow'), get displayLabel() { return presetLabelText('bow') }, directive: 'a narrow burgundy ribbon bow at the collar' },
]
