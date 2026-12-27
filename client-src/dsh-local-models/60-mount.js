  },
}

// 宿主把模块加载器注入到 window；缺失时只报一句可读的警告，不让整段脚本求值抛错。
const localModelsLoader = typeof window !== 'undefined' ? window.__ModuleLoader__ : undefined
if (localModelsLoader && typeof localModelsLoader.load === 'function') {
  localModelsLoader.load(LOCAL_MODELS_MODULE)
} else if (typeof console !== 'undefined' && typeof console.warn === 'function') {
  console.warn('[dsh-local-models] 未找到 window.__ModuleLoader__.load，「本地模型」标签页未注册')
}
