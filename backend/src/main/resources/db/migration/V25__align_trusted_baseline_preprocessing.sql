-- The V6 artifact is registered as adaptive-mnist-v3 by the model service.
-- Update only that exact artifact and leave historical recognitions and other models intact.
UPDATE t_v2_model
SET preprocess_version = 'adaptive-mnist-v3'
WHERE scope = 'PUBLIC'
  AND external_id = 'mnist-cnn-w1'
  AND version = 'w2-canvas-photo-3epoch'
  AND artifact = 'w2-canvas-photo/checkpoint.pt'
  AND sha256 = '72e27abd7440c47dce6196f0624d82704935297adbbd4da86edb4418fafed2aa'
  AND preprocess_version = 'adaptive-mnist-v2';
