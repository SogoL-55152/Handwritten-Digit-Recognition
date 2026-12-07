"""早停相关：参数校验与训练脚本签名。"""
import inspect

import pytest

from api.internal_v2 import _validate_training_params
from train_canvas_aug import run


def params(**overrides):
    base = {
        "epochs": 1, "samples": 1000, "batchSize": 64, "learningRate": 0.001, "seed": 7,
        "photoRatio": 0.5, "useEmnist": False, "initFrom": None, "datasetVersionId": None,
        "dataDir": None, "earlyStop": False, "patience": 3,
        "trainFrom": "all", "trainableLayers": ["conv1", "conv2", "fc1", "fc2"],
        "aug": {"rotate": 0.3, "scale": 0, "brightness": 0, "blur": 0, "mosaic": 0},
        "domainSimulation": True,
    }
    base.update(overrides)
    return base


def test_early_stop_fields_are_accepted():
    assert _validate_training_params(params()) is None
    assert _validate_training_params(params(earlyStop=True, patience=5)) is None


@pytest.mark.parametrize("epochs", [1, 6, 100])
def test_training_accepts_epochs_in_range(epochs):
    assert _validate_training_params(params(epochs=epochs)) is None


@pytest.mark.parametrize("epochs", [0, 101, 1.5, True])
def test_training_rejects_invalid_epochs(epochs):
    assert _validate_training_params(params(epochs=epochs)) == "epochs 必须在 1..100"


def test_early_stop_validation_rejects_bad_values():
    assert "earlyStop" in _validate_training_params(params(earlyStop="yes"))
    assert "patience" in _validate_training_params(params(patience=0))
    assert "patience" in _validate_training_params(params(patience=11))
    assert "patience" in _validate_training_params(params(patience=True))


def test_run_accepts_early_stop_arguments():
    signature = inspect.signature(run)
    assert "early_stop" in signature.parameters
    assert "patience" in signature.parameters
    assert signature.parameters["early_stop"].default is False
    assert signature.parameters["patience"].default == 3


def test_domain_simulation_switch_validation():
    """域模拟开关：默认档必须保持开启（生产档），非法值要被拒。"""
    assert _validate_training_params(params()) is None
    assert _validate_training_params(params(domainSimulation=False)) is None
    assert "domainSimulation" in _validate_training_params(params(domainSimulation="off"))
    assert "domainSimulation" in _validate_training_params(params(domainSimulation=None))
    # 字段集合是严格相等的：漏字段必须报错，避免"以为关了其实没关"
    missing = params()
    missing.pop("domainSimulation")
    assert _validate_training_params(missing) is not None


def test_run_defaults_to_domain_simulation_on():
    signature = inspect.signature(run)
    assert "domain_simulation" in signature.parameters
    assert signature.parameters["domain_simulation"].default is True
