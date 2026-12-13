// Shared by on-demand video references and the offline reference maintenance tools.
export const PHOTO_VIEWS: Record<string, { suffix: string; negSuffix: string }> = {
  ref_01_face_closeup: {
    suffix: "face and eyes extreme close-up portrait, 85mm f/1.4 shallow depth of field, soft bokeh, expressive anime eyes, looking at viewer, subtle gentle expression, soft cinematic studio key light, highly detailed facial features and skin texture",
    negSuffix: "full body, upper body, hands, extra limbs, blurry face, bad eyes, lowres",
  },
  ref_02_half_medium: {
    suffix: "upper body focus, medium shot, waist up, cowboy shot, 3/4 view angle, hands visible resting naturally near waist, detailed outfit layers, fabric folds, cinematic soft studio lighting",
    negSuffix: "full body, legs, feet, shoes, boots, bad anatomy, bad hands, extra limbs, cropped shoulders, blurry",
  },
  ref_03_full_dynamic: {
    suffix: "full body standing, entire figure visible from head to toe, front view, facing camera, looking at viewer, complete head, entire legs, full feet and shoes completely on the ground without cropping, clean studio floor shadow, balanced standing posture, full outfit details",
    negSuffix: "back view, from behind, rear view, cropped head, cropped feet, cut off feet, out of frame, bad proportions, distorted legs",
  },
  ref_04_back_rear: {
    suffix: "45 degree angle from behind, looking back over shoulder toward camera, back view focus, back of hair, hair flow, rear outfit details, cinematic rim lighting, dramatic backlight, edge glow",
    negSuffix: "front view, facing camera, frontal face, bad anatomy, lowres",
  }
};

export const PHOTO_QUALITY = "best quality, score_7, score_9, very aesthetic, ultra detailed, clean studio lighting"
export const PHOTO_NEGATIVE = "bad anatomy, bad hands, extra limbs, extra arms, extra legs, poorly drawn face, poorly drawn hands, missing fingers, extra digits, cropped, split image, split screen, multiple views, comic panel, collaged, sketch, lowres, blurry, jpeg artifacts, watermark, signature"

// 参考页专用负面词，包含双人镜像、肢体融合和背面视角掀裙的排除项。
export const DESIGN_NEGATIVE =
  'worst quality, low quality, lowres, bad anatomy, bad hands, extra fingers, fewer fingers, missing fingers, extra limbs, missing limbs, deformed, mutilated, disfigured, bad proportions, duplicate, cloned face, ugly, blurry, jpeg artifacts, watermark, text, signature, logo, monochrome, grayscale, frame, border, username, artist name, bad_prompt, bad_prompt_version2, bad-hands-5, ng_deepnegative_v1_75t, scenery, cityscape, complex_background, identical twins, merged bodies, fused limbs, duplicate person, swapped hair, extra person, skirt lift, lifted skirt, skirt blown up';

// 视角模板使用标准视角词，排除项集中在 NEGATIVE。
export const DESIGN_VIEWS: Partial<Record<string, string>> = {
  front: 'front_view, facing_viewer, looking_at_viewer, solo, single character',
  side: 'side_view, profile, looking_ahead, solo, single character',
  back: 'back_view, from_behind, solo, single character',
};
// 自然站姿 + 单一角色 + 单角度（避免 character_sheet 把多角度塞进一张图）
export const DESIGN_SHEET =
  'standing, full_body, natural_pose, hands_relaxed, one_hand_at_side, simple_background, plain_background, gray_background, even_lighting, soft_lighting, character_reference, reference_sheet, design_reference';

export const DESIGN_QUALITY = 'score_7, score_6, masterpiece, best quality'
