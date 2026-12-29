#ifndef HUIYU_LIVE2D_MODEL_H
#define HUIYU_LIVE2D_MODEL_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct l2d_model l2d_model;

typedef struct l2d_drawable_frame {
    uint64_t position_revision;
    int32_t render_order;
    int32_t visible;
    float opacity;
    float multiply_color[4];
    float screen_color[4];
} l2d_drawable_frame;

#define L2D_COLOR_BLEND_NORMAL 0
#define L2D_COLOR_BLEND_ADD 1
#define L2D_COLOR_BLEND_MULTIPLY 2
#define L2D_COLOR_BLEND_SCREEN 3
#define L2D_ALPHA_BLEND_OVER 0

int l2d_initialize(void);

l2d_model* l2d_model_create(const uint8_t* moc_data, size_t moc_size,
                            const uint8_t* model3_data, size_t model3_size);
void l2d_model_destroy(l2d_model* m);

int l2d_model_add_motion(l2d_model* m, const char* group, int index,
                         const uint8_t* json, size_t size);
int l2d_model_add_expression(l2d_model* m, const char* name,
                             const uint8_t* json, size_t size);
int l2d_model_load_physics(l2d_model* m, const uint8_t* json, size_t size);
int l2d_model_load_pose(l2d_model* m, const uint8_t* json, size_t size);

int64_t l2d_model_start_motion(l2d_model* m, const char* group, int index, int priority);
int64_t l2d_model_start_expression(l2d_model* m, const char* name, int priority);
int l2d_model_is_finished(l2d_model* m, int64_t handle);

void l2d_model_set_parameter(l2d_model* m, const char* id, float value, float weight);
float l2d_model_get_parameter(l2d_model* m, const char* id);
void l2d_model_set_parameter_by_index(l2d_model* m, int index, float value, float weight);
float l2d_model_get_parameter_by_index(l2d_model* m, int index);
void l2d_model_reset_all_parameters(l2d_model* m);

void l2d_model_update(l2d_model* m, float delta_time_seconds);

float l2d_model_canvas_width(l2d_model* m);
float l2d_model_canvas_height(l2d_model* m);
int l2d_model_parameter_index(l2d_model* m, const char* id);
int l2d_model_drawable_count(l2d_model* m);
int l2d_model_drawable_index(l2d_model* m, const char* id);

int l2d_model_drawable_vertex_count(l2d_model* m, int index);
const float* l2d_model_drawable_positions(l2d_model* m, int index);
const float* l2d_model_drawable_uvs(l2d_model* m, int index);
const uint16_t* l2d_model_drawable_indices(l2d_model* m, int index);
int l2d_model_drawable_index_count(l2d_model* m, int index);
void l2d_model_drawable_frame(l2d_model* m, l2d_drawable_frame* out, size_t count);
int l2d_model_drawable_culling(l2d_model* m, int index);
int l2d_model_drawable_texture_index(l2d_model* m, int index);
int l2d_model_drawable_color_blend(l2d_model* m, int index);
int l2d_model_drawable_alpha_blend(l2d_model* m, int index);
int l2d_model_drawable_mask_count(l2d_model* m, int index);
const int* l2d_model_drawable_masks(l2d_model* m, int index);
int l2d_model_drawable_inverted_mask(l2d_model* m, int index);

int l2d_model_hit_area_count(l2d_model* m);
const char* l2d_model_hit_area_name(l2d_model* m, int index);
int l2d_model_hit_test(l2d_model* m, const char* hit_area_id, float canvas_x, float canvas_y);

#ifdef __cplusplus
}
#endif

#endif
