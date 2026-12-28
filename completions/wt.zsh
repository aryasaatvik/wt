#compdef wt
compdef _wt wt

_wt() {
  local -a subcommands=(
    'new:Create worktree from base branch'
    'create:Create worktree from base branch'
    'sync:Copy selected ignored files between worktrees'
    'scratchpad:Preview or convert local Scratchpad to shared storage'
    'rm:Remove worktree'
    'remove:Remove worktree'
    'ls:List all worktrees'
    'list:List all worktrees'
    'du:Show owned disk usage'
    'scratch:Print a new temp directory for one job in a worktree'
    'artifacts:Preview temporary files tied to a worktree path'
    'reap:Report reapable worktrees (dry run by default)'
  )

  _arguments -C \
    '--verbose[Show detailed rsync output]' \
    '--path[Create at a new checkout path]:destination:_directories' \
    '--no-install[Skip dependency install]' \
    '--no-post-install[Skip the wt.toml post-install command]' \
    '(-h --help)'{-h,--help}'[Show help]' \
    '1:command:->cmd' \
    '*::arg:->args'

  case "$state" in
    cmd)
      _describe 'command' subcommands
      # Also allow bare branch names (implicit create)
      _wt_branches
      ;;
    args)
      case "${words[1]}" in
        rm|remove)
          _arguments \
            '(-D --delete-branch)'{-D,--delete-branch}'[Also delete the branch]' \
            '--dry-run[Run the checks and list what would be removed]' \
            '--keep-xcode[Keep the lane'"'"'s Xcode build outputs]' \
            '--clean-scratch[Also remove the lane'"'"'s verified managed scratch]' \
            '*:worktree:_wt_worktree_targets'
          return
          ;;
        new|create)
          if [[ $CURRENT -eq 2 ]]; then
            _message 'branch name'
          elif [[ $CURRENT -eq 3 ]]; then
            _wt_branches
          fi
          ;;
        sync)
          _arguments \
            '--from[Source worktree]:source:(primary current)' \
            '--to[Target branch or path]:target:_wt_worktree_targets' \
            '--dry-run[Print plan without copying]' \
            '--json[Print machine-readable plan]' \
            '--force[Overwrite conflicting target files]'
          return
          ;;
        scratchpad)
          _arguments \
            '--json[Print migration plan]' \
            '--apply[Apply reviewed migration plan]:plan:_files' \
            '*:worktree:_wt_worktree_targets'
          return
          ;;
        du)
          _arguments \
            '--json[Print machine-readable breakdown]' \
            '--fresh[Remeasure instead of using cache]' \
            '*:worktree:_wt_worktree_targets'
          return
          ;;
        scratch)
          _arguments '1:worktree path:_directories'
          return
          ;;
        artifacts)
          _arguments \
            '--json[Print machine-readable preview]' \
            '1:worktree path:_directories'
          return
          ;;
        reap)
          _arguments \
            '--apply[Remove them (branches are kept)]' \
            '--all[Sweep every repo under ~/Developer]' \
            '--keep-xcode[Keep lanes'"'"' Xcode build outputs]' \
            '--older-than[Only lanes with older last commits]:days:'
          return
          ;;
      esac
      ;;
  esac
}

_wt_branches() {
  local -a branches
  branches=(${(f)"$(git branch --format='%(refname:short)' 2>/dev/null)"})
  _describe 'branch' branches
}

# rm targets: worktree branches plus directory names (how detached worktrees
# are addressed). The primary worktree is excluded.
_wt_worktree_targets() {
  # Never name a local `path`: in zsh it is tied to PATH, so `local path=""`
  # empties PATH for the rest of this function and hides git/coreutils.
  local -a targets
  local primary=""
  local worktree_dir="" branch=""
  while IFS= read -r line; do
    case "$line" in
      "worktree "*)
        worktree_dir="${line#worktree }"
        [[ -z "$primary" ]] && primary="$worktree_dir" && worktree_dir=""
        ;;
      "branch refs/heads/"*)
        branch="${line#branch refs/heads/}"
        ;;
      "")
        if [[ -n "$worktree_dir" ]]; then
          [[ -n "$branch" ]] && targets+=("$branch")
          targets+=("${worktree_dir:t}")
        fi
        worktree_dir="" branch=""
        ;;
    esac
  done < <(git worktree list --porcelain 2>/dev/null; echo)
  _describe 'worktree' targets
}

if [ "${funcstack[1]}" = "_wt" ]; then
  _wt
fi
