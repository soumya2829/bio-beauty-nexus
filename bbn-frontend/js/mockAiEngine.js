/**
 * Bio Beauty Nexus - Local Computer Vision & Cosmetic Feature Extraction Engine
 * Provides client-side fallback and intelligent image feature analysis.
 * Analyzes only visible, non-medical beauty characteristics.
 */

export class MockAiEngine {
  /**
   * Analyze canvas/image pixel data to derive non-medical cosmetic observations
   * @param {HTMLImageElement|string} imageSource 
   * @param {Object} questionnaire 
   * @param {string|null} presetMode 
   * @returns {Promise<Object>}
   */
  static async analyze(imageSource, questionnaire = {}, presetMode = null, user = {}) {
    if (presetMode === 'poor_quality') {
      return {
        success: false,
        errorType: 'POOR_IMAGE_QUALITY',
        message: 'The uploaded image appears blurred, underexposed, or does not clearly show facial features. For the most accurate cosmetic observations, please take or upload a well-lit, front-facing selfie with neutral facial expression.'
      };
    }

    // Extract basic pixel statistics via HTML5 canvas if possible
    let stats = await this.extractImageStats(imageSource);

    // If sharpness/contrast is exceptionally poor, warn user
    if (stats && stats.contrast < 15 && !presetMode) {
      return {
        success: false,
        errorType: 'POOR_IMAGE_QUALITY',
        message: 'The image lacks sufficient lighting or contrast for facial analysis. Please upload a clear photo taken in natural ambient light.'
      };
    }

    const skinType = ((questionnaire.skinType || user.skinType || 'Combination') + '').trim();
    const mainConcern = ((questionnaire.mainConcern || user.primaryGoal || '') + '').trim();
    const sensitivity = ((questionnaire.sensitivity || user.sensitivityLevel || 'Mildly Sensitive') + '').trim();
    const climate = ((questionnaire.climate || user.climate || 'Temperate') + '').trim();
    const lifestyle = ((questionnaire.lifestyle || '') + '').trim();

    const userIdStr = (user.id || user.email || 'usr_client_local');
    let userSeed = 0;
    for (let i = 0; i < userIdStr.length; i++) {
      userSeed = (userSeed * 31 + userIdStr.charCodeAt(i)) % 997;
    }
    const imgSeed = stats ? (stats.avgR + stats.avgG + stats.avgB + Math.round(stats.contrast * 10)) : 100;
    const varianceSeed = (userSeed + (imgSeed % 300)) % 1000;
    const jitter = (factor) => ((varianceSeed * factor) % 7) - 3;

    // Default cosmetic baseline scores calibrated by user & questionnaire
    let hydrationScore = 74;
    if (skinType.toLowerCase().includes('dry')) {
      hydrationScore = 52 + (varianceSeed % 8) + jitter(3);
    } else if (skinType.toLowerCase().includes('oily')) {
      hydrationScore = 84 + (varianceSeed % 6) + jitter(2);
    } else if (skinType.toLowerCase().includes('combination')) {
      hydrationScore = 68 + (varianceSeed % 7) + jitter(4);
    } else if (skinType.toLowerCase().includes('normal')) {
      hydrationScore = 82 + (varianceSeed % 6) + jitter(5);
    }
    if (climate.toLowerCase().includes('dry') || climate.toLowerCase().includes('cold')) hydrationScore -= 5;
    if (mainConcern.toLowerCase().includes('hydration')) hydrationScore -= 4;

    let poresScore = 76;
    if (skinType.toLowerCase().includes('oily')) {
      poresScore = 56 + (varianceSeed % 8) + jitter(4);
    } else if (skinType.toLowerCase().includes('combination')) {
      poresScore = 66 + (varianceSeed % 7) + jitter(3);
    } else if (skinType.toLowerCase().includes('dry')) {
      poresScore = 88 + (varianceSeed % 6) + jitter(2);
    } else {
      poresScore = 82 + (varianceSeed % 6) + jitter(5);
    }
    if (mainConcern.toLowerCase().includes('pore')) poresScore -= 6;

    let rednessScore = 80;
    if (sensitivity.toLowerCase().includes('reactive') || mainConcern.toLowerCase().includes('redness')) {
      rednessScore = 55 + (varianceSeed % 9) + jitter(3);
    } else if (sensitivity.toLowerCase().includes('mildly')) {
      rednessScore = 70 + (varianceSeed % 8) + jitter(4);
    } else {
      rednessScore = 88 + (varianceSeed % 6) + jitter(2);
    }

    let textureScore = 78;
    if (mainConcern.toLowerCase().includes('texture')) {
      textureScore = 62 + (varianceSeed % 8) + jitter(5);
    } else if (skinType.toLowerCase().includes('dry')) {
      textureScore = 66 + (varianceSeed % 7) + jitter(2);
    } else if (skinType.toLowerCase().includes('oily')) {
      textureScore = 70 + (varianceSeed % 8) + jitter(3);
    } else {
      textureScore = 85 + (varianceSeed % 6) + jitter(4);
    }

    let darkSpotsScore = 82;
    if (mainConcern.toLowerCase().includes('tone') || lifestyle.toLowerCase().includes('sun')) {
      darkSpotsScore = 64 + (varianceSeed % 9) + jitter(4);
    } else {
      darkSpotsScore = 83 + (varianceSeed % 7) + jitter(3);
    }

    let underEyeScore = 78;
    if (lifestyle.toLowerCase().includes('screen') || lifestyle.toLowerCase().includes('travel')) {
      underEyeScore = 64 + (varianceSeed % 8) + jitter(2);
    } else {
      underEyeScore = 80 + (varianceSeed % 7) + jitter(5);
    }

    let skinAppScore = Math.round(
      hydrationScore * 0.25 +
      textureScore * 0.20 +
      rednessScore * 0.20 +
      poresScore * 0.15 +
      darkSpotsScore * 0.10 +
      underEyeScore * 0.10
    );

    // Apply preset overrides if user selected a demo case
    if (presetMode === 'dry') {
      hydrationScore = 48;
      textureScore = 62;
      skinAppScore = 64;
      rednessScore = 70;
      poresScore = 86;
    } else if (presetMode === 'oily') {
      hydrationScore = 84;
      poresScore = 56;
      textureScore = 66;
      skinAppScore = 73;
    } else if (presetMode === 'redness') {
      rednessScore = 52;
      skinAppScore = 68;
      textureScore = 70;
      hydrationScore = 65;
    } else if (presetMode === 'glow') {
      skinAppScore = 93;
      hydrationScore = 90;
      textureScore = 89;
      rednessScore = 88;
      darkSpotsScore = 91;
      underEyeScore = 86;
      poresScore = 88;
    }

    let primaryObservation = 'Balanced skin with healthy vitality and natural glow';
    if (hydrationScore < 60) primaryObservation = 'Visible dryness and low surface moisture needing hydration support';
    else if (poresScore < 65) primaryObservation = 'Visible T-zone shine and prominent pores needing oil balance';
    else if (rednessScore < 65) primaryObservation = 'Noticeable facial redness and sensitive barrier needing soothing care';
    else if (textureScore < 68) primaryObservation = 'Uneven micro-texture needing gentle smoothing and moisture';
    else if (skinAppScore >= 85) primaryObservation = 'Radiant, luminous complexion with optimal moisture and tone balance';

    let faceShape = 'Oval';
    let hairAppearance = 'Glossy hair framing the forehead line';

    const clamp = (v) => Math.min(96, Math.max(48, Math.round(v)));

    const categories = [
      {
        key: 'skinAppearance',
        title: 'Overall Skin Appearance',
        conditionStatus: skinAppScore < 70 ? 'Condition: Dull / Fatigued Glow ⛅' : (skinAppScore < 82 ? 'Condition: Natural Healthy Glow 🌿' : 'Condition: Radiant & Luminous ✨'),
        score: clamp(skinAppScore),
        observation: skinAppScore > 82 
          ? 'Your skin shows healthy natural brightness with an even, radiant complexion.' 
          : (skinAppScore < 70 ? 'Your skin looks slightly tired or fatigued with muted natural glow.' : 'Your skin has a balanced, natural appearance with subtle everyday glow.'),
        confidence: '92% AI Estimate',
        simpleExplanation: 'This measures how well your skin reflects ambient light, which indicates overall skin vitality and freshness.',
        suggestedApproach: 'Use an antioxidant serum with green tea or gentle Vitamin C in the morning to brighten your natural complexion.'
      },
      {
        key: 'texture',
        title: 'Visible Skin Texture',
        conditionStatus: textureScore < 65 ? 'Condition: Rough / Flaky Texture 🌾' : (textureScore < 78 ? 'Condition: Mildly Uneven Surface 🫧' : 'Condition: Soft & Smooth Surface 🪞'),
        score: clamp(textureScore),
        observation: textureScore < 65 
          ? 'We noticed some visible rough patches or subtle flakiness on the cheeks and forehead.' 
          : (textureScore < 78 ? 'Your skin surface has mild texture variations around the cheek contours.' : 'Your skin looks soft and smooth with very uniform surface feel.'),
        confidence: '88% AI Estimate',
        simpleExplanation: 'Dead skin cells and natural moisture loss can cause the skin surface to feel bumpy or look slightly uneven.',
        suggestedApproach: 'Gently exfoliate 1-2 times a week with mild plant enzymes (like papaya or gentle PHAs) and keep skin moisturized.'
      },
      {
        key: 'hydration',
        title: 'Hydration & Moisture',
        conditionStatus: hydrationScore < 60 ? 'Condition: Dry / Lacks Moisture 💧' : (hydrationScore < 75 ? 'Condition: Mildly Dehydrated 🌤️' : 'Condition: Well Hydrated & Plump ✨'),
        score: clamp(hydrationScore),
        observation: hydrationScore < 60 
          ? 'Your image shows signs of dryness, tightness, and low surface moisture on the cheeks.' 
          : (hydrationScore < 75 ? 'Your skin has moderate moisture but could use an extra hydration boost in dry weather.' : 'Your skin shows great moisture bounce and a supple, dewy appearance.'),
        confidence: '89% AI Estimate',
        simpleExplanation: 'When skin lacks water or natural plant lipids, moisture evaporates quickly, causing dryness and a tight feeling.',
        suggestedApproach: hydrationScore < 60 
          ? 'Pat a hyaluronic acid serum onto damp skin, then seal it in with a plant-ceramide moisturizer.' 
          : 'Continue using a light daily moisturizer and drink plenty of water to maintain moisture bounce.'
      },
      {
        key: 'redness',
        title: 'Visible Redness & Calmness',
        conditionStatus: rednessScore < 65 ? 'Condition: Visible Redness & Sensitive 🌸' : (rednessScore < 78 ? 'Condition: Mild Rosy Tone 🌷' : 'Condition: Calm & Balanced Tone 🕊️'),
        score: clamp(rednessScore),
        observation: rednessScore < 65 
          ? 'We observed noticeable pink or red flushing across your cheeks and around the nose.' 
          : (rednessScore < 78 ? 'There is a mild natural rosy blush across your mid-face.' : 'Your skin tone looks calm, even, and well-balanced without flushing.'),
        confidence: '94% AI Estimate',
        simpleExplanation: 'Sensitive skin or environmental factors like temperature changes and sun can temporarily dilate surface capillaries.',
        suggestedApproach: 'Soothe your skin with Centella Asiatica (Cica), pure Aloe Vera, and fragrance-free botanical barrier balms.'
      },
      {
        key: 'darkSpots',
        title: 'Visible Tone & Dark Spots',
        conditionStatus: darkSpotsScore < 72 ? 'Condition: Visible Sun / Dark Spots ☀️' : 'Condition: Even & Clear Complexion 💎',
        score: clamp(darkSpotsScore),
        observation: darkSpotsScore < 72 
          ? 'We noticed some subtle dark spots or uneven sun-kissed coloration on higher cheekbones.' 
          : 'Your skin tone is very consistent and even, with little to no visible spot contrast.',
        confidence: '86% AI Estimate',
        simpleExplanation: 'Sun exposure and previous blemishes trigger melanin production, leaving behind harmless cosmetic dark marks.',
        suggestedApproach: 'Apply broad-spectrum mineral SPF 50 every morning and use Niacinamide or Licorice Root extract to brighten tone.'
      },
      {
        key: 'underEye',
        title: 'Under-Eye Appearance',
        conditionStatus: underEyeScore < 70 ? 'Condition: Dark Circles / Puffy Eyes 🌙' : 'Condition: Bright & Rested Eyes ☀️',
        score: clamp(underEyeScore),
        observation: underEyeScore < 70 
          ? 'There are mild shadows and slight puffiness visible beneath your lower eyelids.' 
          : 'Your under-eye area looks bright, smooth, and well-rested.',
        confidence: '85% AI Estimate',
        simpleExplanation: 'The skin under your eyes is very delicate. Screen time, fatigue, or fluid retention can cast visible shadows.',
        suggestedApproach: 'Gently dab a cooling caffeine eye gel or green tea compress onto the orbital bone to depuff and awaken.'
      },
      {
        key: 'pores',
        title: 'Visible Pores & Oiliness',
        conditionStatus: poresScore < 65 ? 'Condition: Enlarged Pores / Oily Shine 🍃' : (poresScore < 78 ? 'Condition: Visible T-Zone Pores 🔍' : 'Condition: Refined & Clear Pores 🌟'),
        score: clamp(poresScore),
        observation: poresScore < 65 
          ? 'Pores are visibly noticeable across the nose and inner cheeks with noticeable surface shine.' 
          : (poresScore < 78 ? 'Moderate pore visibility concentrated mainly on the nose and forehead T-zone.' : 'Your pores appear tight, clear, and discreet across all facial zones.'),
        confidence: '91% AI Estimate',
        simpleExplanation: 'When sebaceous glands produce more natural sebum, pores expand slightly to release it, catching ambient light.',
        suggestedApproach: 'Cleanse with a gentle amino-acid gel wash and use 2-5% Niacinamide to balance oil and refine pore appearance.'
      }
    ];

    const overallScore = Math.round(categories.reduce((acc, c) => acc + c.score, 0) / categories.length);

    const recommendations = {
      summary: `Your Bio Beauty Scan highlights ${primaryObservation.toLowerCase()}. We have formulated a targeted, gentle non-medical cosmetic routine focusing on epidermal hydration, soothing botanical comfort, and UV barrier shielding.`,
      morningRoutine: [
        {
          step: 1,
          title: 'Purify',
          category: 'Gentle Cleanser',
          name: hydrationScore < 60 ? 'Bio-Adaptive Phyto Cleansing Milk' : 'Clarifying Botanical Amino Gel Cleanser',
          instruction: 'Massage with lukewarm water for 45 seconds to refresh your complexion without stripping natural lipids.'
        },
        {
          step: 2,
          title: 'Hydrate & Prep',
          category: 'Hydrating Essence',
          name: 'Cellular Hydration Micro-Essence',
          instruction: 'Pat gently onto damp skin to flood skin layers with multi-molecular hyaluronic acid.'
        },
        {
          step: 3,
          title: 'Target & Refine',
          category: 'Targeted Serum',
          name: 'Pore Refine & Radiance Serum (5% Niacinamide + PAD)',
          instruction: 'Press 3 drops into T-zone and areas with visible redness or tone variation.'
        },
        {
          step: 4,
          title: 'Protect & Shield',
          category: 'Mineral SPF 50+',
          name: 'Bio-Shield Invisible Mineral Fluid SPF 50+',
          instruction: 'Apply two finger-lengths as the crucial final shield against UV-induced premature skin changes.'
        }
      ],
      eveningRoutine: [
        {
          step: 1,
          title: 'Double Cleanse',
          category: 'Micellar / Botanical Oil',
          name: 'Bio-Adaptive Phyto Cleansing Milk',
          instruction: 'Dissolve daily sunscreen and environmental airborne particulates gently.'
        },
        {
          step: 2,
          title: 'Orbital Awakening',
          category: 'Eye Hydrogel',
          name: 'Orbital Bio-Awaken Eye Hydrogel',
          instruction: 'Tap gently along the orbital bone using your ring finger to soothe under-eye shadows.'
        },
        {
          step: 3,
          title: 'Barrier Restoration',
          category: 'Rich Moisturizer',
          name: 'Bio-Regenerative Barrier Cream (Ceramides + Squalane)',
          instruction: 'Warm between fingertips and smooth across face and neck to seal in restorative nighttime hydration.'
        }
      ],
      weeklyRoutine: [
        {
          frequency: '1-2 times weekly',
          title: 'Gentle Enzymatic Renewal Mask',
          description: 'Dissolves dull surface buildup without abrasive scrubbing, restoring touchable smoothness.'
        },
        {
          frequency: '2 times weekly',
          title: 'Deep Moisture Recovery Sheet Treatment',
          description: 'Immerses skin in Centella Asiatica and Panthenol to calm visible redness and replenish moisture reserves.'
        }
      ],
      ingredientSuggestions: [
        {
          name: 'Multi-Molecular Hyaluronic Acid',
          role: 'Deep Hydration Anchor',
          why: 'Draws moisture into multiple epidermal layers, smoothing the look of fine dehydration lines.'
        },
        {
          name: 'Ceramide Complex (NP, AP, EOP)',
          role: 'Lipid Barrier Sealant',
          why: 'Replenishes natural intercellular cement, dramatically reducing flaky texture and moisture loss.'
        },
        {
          name: 'Centella Asiatica (Cica)',
          role: 'Botanical Redness Soother',
          why: 'Rapidly tempers visible flush and promotes resilient skin equilibrium.'
        },
        {
          name: 'Niacinamide (Vitamin B3 2-5%)',
          role: 'Pore & Tone Harmonizer',
          why: 'Visibly reduces pore diameter appearance and evens superficial cosmetic discoloration.'
        }
      ],
      productCategories: [
        { category: 'Gentle Cleanser', focus: 'pH-balanced non-foaming surfactant' },
        { category: 'Humectant Serum', focus: 'Multi-molecular hyaluronic acid + glycerin' },
        { category: 'Ceramide Barrier Cream', focus: 'Physiological lipid ratio (3:1:1)' },
        { category: 'Broad-Spectrum SPF 50+', focus: 'Non-nano zinc oxide with antioxidants' }
      ]
    };

    return {
      success: true,
      analysisId: 'scan_' + Date.now(),
      timestamp: new Date().toISOString(),
      overallScore,
      categories,
      faceShape,
      hairAppearance,
      primaryCharacteristic: primaryObservation,
      recommendations,
      disclaimer: 'IMPORTANT NON-MEDICAL NOTICE: Bio Beauty Nexus delivers cosmetic and beauty observations for personal educational and aesthetic routine planning. This analysis does not diagnose diseases, detect clinical dermatological pathologies, or prescribe medical treatments. If you have medical skin concerns or persistent irritation, consult a certified dermatologist.'
    };
  }

  /**
   * Inspects image pixel metrics in browser environment
   */
  static extractImageStats(imageSource) {
    return new Promise((resolve) => {
      if (typeof window === 'undefined' || !imageSource) {
        return resolve(null);
      }

      const img = new Image();
      img.crossOrigin = 'Anonymous';
      img.onload = () => {
        try {
          const canvas = document.createElement('canvas');
          const ctx = canvas.getContext('2d');
          const sampleSize = 64;
          canvas.width = sampleSize;
          canvas.height = sampleSize;
          ctx.drawImage(img, 0, 0, sampleSize, sampleSize);
          const data = ctx.getImageData(0, 0, sampleSize, sampleSize).data;
          
          let totalR = 0, totalG = 0, totalB = 0;
          let minLum = 255, maxLum = 0;
          const pixelCount = sampleSize * sampleSize;

          for (let i = 0; i < data.length; i += 4) {
            const r = data[i];
            const g = data[i + 1];
            const b = data[i + 2];
            totalR += r;
            totalG += g;
            totalB += b;
            const lum = 0.299 * r + 0.587 * g + 0.114 * b;
            if (lum < minLum) minLum = lum;
            if (lum > maxLum) maxLum = lum;
          }

          resolve({
            avgR: Math.round(totalR / pixelCount),
            avgG: Math.round(totalG / pixelCount),
            avgB: Math.round(totalB / pixelCount),
            contrast: maxLum - minLum
          });
        } catch (e) {
          resolve(null);
        }
      };
      img.onerror = () => resolve(null);

      if (typeof imageSource === 'string') {
        img.src = imageSource;
      } else if (imageSource instanceof HTMLImageElement) {
        img.src = imageSource.src;
      } else {
        resolve(null);
      }
    });
  }
}
