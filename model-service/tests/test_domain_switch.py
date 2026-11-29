"""域模拟开关（domainSimulation）的离线契约测试。

关闭域模拟时训练输入直接取 MNIST 原图，用 _StaticInputs 顶替 StreamingRenderer。
这里只验证"接口和行为契约"，不跑训练（训练需要 torch 与真实数据）。
"""
import numpy as np

from train_canvas_aug import _StaticInputs


def test_static_inputs_satisfies_renderer_contract():
    inputs = np.zeros((7, 1, 28, 28), dtype=np.float32)
    renderer = _StaticInputs(inputs)

    assert renderer.inputs is inputs
    assert renderer.skipped == 0
    assert renderer.cache_file is None, "关闭域模拟不应产生/依赖训练集缓存文件"
    # 全部样本都算"已渲染完成"，训练循环的 wait() 不会阻塞
    assert bool(renderer.done.all())
    assert renderer.done.shape == (len(inputs),)

    # 训练循环里会调用的三个方法都必须存在且无副作用
    assert renderer.start(np.arange(len(inputs))) is None
    assert renderer.wait(np.arange(4)) is None
    assert renderer.finish() == 0
