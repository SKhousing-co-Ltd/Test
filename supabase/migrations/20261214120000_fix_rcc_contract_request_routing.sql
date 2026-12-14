-- RCC requests are contract changes and should follow the contract workflow.
update public.appsuite_request_code_classification
   set display_name = '契約変更',
       action_type = 'contract_update',
       updated_at = now()
 where appsuite_code = 'RCC';

-- Keep active historical RCC requests on the same contract workflow route.
update public.change_request
   set request_type = 'contract_update',
       classification_category = 'change',
       title = regexp_replace(title, '^その他:', '契約変更:'),
       summary = '契約変更稟議です。申請内容と現在の契約を照合し、対象契約と変更内容を確認してください。',
       updated_at = now()
 where appsuite_code = 'RCC'
   and request_type = 'other'
   and status not in ('applied', 'excluded');

update public.change_request
   set classification_category = 'change',
       updated_at = now()
 where appsuite_code = 'RCC'
   and classification_category is distinct from 'change';
