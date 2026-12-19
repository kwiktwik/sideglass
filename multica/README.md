# Play workflows

These files are the Play app rebuild and Play app improve workflows, and the skills those steps follow. Change them here. Then apply the change to Multica so the live workflow matches the commit.

Workflow ids:

- Play app rebuild: `32bfa1ad-dc8d-4629-921a-31ce1044baf0` (project `0b8137d5-d5bd-4025-9218-8942c9562563`)
- Play app improve: `2378f75d-28cb-4e6f-8845-0adcb53dbae0` (project `753868cb-f48b-405f-b1c2-71f322ac0bdf`)

Apply a workflow:

```sh
jq '.steps' multica/play-app-rebuild.json > /tmp/steps.json
multica workflow update 32bfa1ad-dc8d-4629-921a-31ce1044baf0 \
  --description "$(jq -r .description multica/play-app-rebuild.json)" \
  --steps-file /tmp/steps.json
```

Use the improve file and its id the same way.

Apply a skill. Read the current revision first. `--base-revision` refuses the update if someone changed the live skill after that revision.

```sh
multica skill get dbc923bd-eb6a-4581-a213-b20261fc3a71 --output json
multica skill update dbc923bd-eb6a-4581-a213-b20261fc3a71 \
  --base-revision <revision> \
  --content-file multica/skills/play-app/SKILL.md
```

`play-app-improve` is `b8b8fea3-9729-4def-970e-ef9fe4ef1452`.
