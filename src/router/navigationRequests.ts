import { shallowRef, ref } from 'vue'
import { isNavigationFailure, NavigationFailureType, type Router, type RouteLocationNormalized } from 'vue-router'

/** 菜单、快捷键与路由共享同一搜索面板。 */
export type SearchOpenSource = 'keyboard' | 'pointer'

// 序号让连续两次打开或关闭请求都能触发面板监听。
const openRequest = ref(0)
const closeRequest = ref(0)
const openSource = ref<SearchOpenSource>('keyboard')

/** 供任意组件调用：请求打开全局搜索面板。 */
export function openGlobalSearch(source: SearchOpenSource = 'pointer') {
  openSource.value = source
  openRequest.value += 1
}

/** Navigation releases search ownership before any asynchronous route preparation. */
export function closeGlobalSearch() { closeRequest.value++ }

/** 仅供 GlobalSearch 宿主组件读取与监听。 */
export function useGlobalSearchRequest() {
  return { openRequest, openSource, closeRequest }
}

export const routeRecovery = shallowRef<{ kind: 'route' | 'panel'; target: string } | null>(null)

export function installRouteRecovery(router: Router) {
  let latestTarget: RouteLocationNormalized | null = null
  router.beforeEach(to => { latestTarget = to })
  router.onError((_error, to, from) => {
    // A superseded import can reject while the newer destination is still
    // loading, with the old current route unchanged. Recover only the latest.
    if (latestTarget !== to || router.currentRoute.value !== from) return
    routeRecovery.value = { kind: 'route', target: to.fullPath }
  })
  router.afterEach((to, from, failure) => {
    // Returning to the current page cancels a pending destination without
    // running beforeEach, but its late import must still be ignored.
    if (isNavigationFailure(failure, NavigationFailureType.duplicated)) latestTarget = to
    if (!failure) {
      const recovery = routeRecovery.value
      routeRecovery.value = recovery?.kind === 'panel' && to.path === from.path
        ? { kind: 'panel', target: to.fullPath }
        : null
    }
  })
}
