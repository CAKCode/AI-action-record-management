"""Shared Jenkins data must survive both slot replacement and repeated deployment."""
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

REPO = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(REPO / "deploy"), str(REPO / "bin/pod")]
import kube
import local


class JenkinsVolumeTest(unittest.TestCase):
    def test_idle_and_managed_containers_use_the_entire_same_writable_claim(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            jenkins, releases, skills, snapshot = [root / key for key in ("jenkins", "releases", "skills", "snapshot")]
            for directory in (jenkins, releases, skills, snapshot):
                directory.mkdir()
            cfg = {"jenkinsData": str(jenkins), "globalSkills": str(skills), "releases": str(releases),
                   "claims": {str(p): p.name for p in (jenkins, releases, skills, snapshot)},
                   "instance": "fixture", "pools": [{"size": 1, "nodeSelector": {}}], "resources": {},
                   "agent": "/app/agent.py", "image": "fixture", "imagePullPolicy": "Never"}
            # The local deployment places SSH and other instance paths on one PVC.
            cfg["sshVolume"] = {"claim": "skills", "subPath": "projects/.ssh"}
            idle = kube.standby(cfg, 1)
            busy = kube.manifest(cfg, "session", "generation", [(str(snapshot), "/home/jenkins/.codex/skills", True)], 1)
            for pod in (idle, busy):
                spec = pod["spec"]
                volume, = [v["name"] for v in spec["volumes"] if v["persistentVolumeClaim"]["claimName"] == "jenkins"]
                for container in spec["containers"]:
                    ssh, = [m for m in container["volumeMounts"] if m["mountPath"] == "/root/.ssh"]
                    self.assertTrue(ssh["readOnly"])
                    self.assertEqual(ssh["subPath"], "projects/.ssh")
                    self.assertEqual(next(v for v in spec["volumes"] if v["name"] == ssh["name"])
                                     ["persistentVolumeClaim"]["claimName"], "skills")
                    mount, = [m for m in container["volumeMounts"] if m["mountPath"] == "/data/jenkins"]
                    self.assertEqual(mount, {"name": volume, "mountPath": "/data/jenkins", "readOnly": False})
            self.assertFalse(kube.standby_needs_update(cfg, idle))
            updated = {**cfg, "claims": {**cfg["claims"], "/opt/connect2cli": "app-next"},
                       "claimSubPaths": {"/opt/connect2cli": "app-releases/next"}}
            self.assertFalse(kube.standby_needs_update(updated, idle))
            self.assertTrue(kube.standby_needs_update({**cfg, "mcpConfigRevision": "rotated-config"}, idle))
            old = idle["spec"]["containers"][0]["volumeMounts"]
            old[:] = [mount for mount in old if mount["mountPath"] != "/data/jenkins"]
            self.assertTrue(kube.standby_needs_update(cfg, idle))

    def test_failed_seed_retries_without_overwriting_existing_business_data(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp)/"jenkins"
            def copy_seed(*args):
                Path(args[-1]).mkdir()
                (Path(args[-1])/"original").write_text("from 8091")
                if args[-2].endswith("/robot"):
                    raise OSError("fixture copy failure")

            with patch.object(local.subprocess, "run", return_value=subprocess.CompletedProcess([], 0)), \
                    patch.object(local, "run", side_effect=copy_seed):
                with self.assertRaisesRegex(OSError, "fixture copy failure"):
                    local.prepare_jenkins("source", target)
            self.assertFalse(target.exists())
            with patch.object(local.subprocess, "run", return_value=subprocess.CompletedProcess([], 0)), \
                    patch.object(local, "run", side_effect=lambda *args: (Path(args[-1]).mkdir(), (Path(args[-1])/"seed").touch())):
                self.assertEqual(local.prepare_jenkins("source", target), target)
            self.assertEqual({p.name for p in target.iterdir()}, {"conf", "robot", "tools", "testfile", "log"})
            operator_file = target/"testfile"/"existing.flv"
            operator_file.write_bytes(b"original")
            with patch.object(local, "run", side_effect=AssertionError("unexpected reinitialization")):
                local.prepare_jenkins("source", target)
            self.assertEqual(operator_file.read_bytes(), b"original")

    def test_precreated_target_keeps_inode_and_operator_content_while_filling_missing_dirs(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp)/"jenkins"
            target.mkdir()
            inode=target.stat().st_ino
            (target/"conf").mkdir()
            owned=target/"conf"/"production"
            owned.write_text("keep")
            def seed(*args):
                d=Path(args[-1]);d.mkdir();(d/"seed").touch()
            with patch.object(local.subprocess,"run",return_value=subprocess.CompletedProcess([],0)), patch.object(local,"run",side_effect=seed):
                local.prepare_jenkins("source",target)
            self.assertEqual(target.stat().st_ino,inode)
            self.assertEqual(owned.read_text(),"keep")
            self.assertTrue((target/"robot"/"seed").is_file())
            self.assertTrue((target/"log").is_dir())
            self.assertTrue((target/"testfile").is_dir())


if __name__ == "__main__":
    unittest.main()
